#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};

const AUDIO_EXTS: &[&str] = &["wav", "m4a", "mp3", "flac", "ogg", "aac", "mp4"];

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AppConfig {
    #[serde(default)]
    who_spoke_home: Option<String>,
    #[serde(default)]
    recordings_dir: Option<String>,
    #[serde(default)]
    data_dir: Option<String>,
    #[serde(default)]
    self_name: Option<String>,
    #[serde(default)]
    assistant_wrapper: Vec<String>,
    #[serde(default)]
    llm_base_url: Option<String>,
    #[serde(default)]
    llm_model: Option<String>,
    #[serde(default)]
    llm_api_key: Option<String>,
    #[serde(default)]
    cli_auto_approve: bool,
}

fn config_file_path() -> PathBuf {
    std::env::var("WHO_SPOKE_CONFIG")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            dirs::home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join(".config/who-spoke/config.json")
        })
}

fn load_app_config() -> AppConfig {
    let cfg_path = config_file_path();
    fs::read_to_string(&cfg_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

#[tauri::command]
fn load_assistant_history() -> Option<String> {
    let p = data_dir().join("assistant_history.json");
    fs::read_to_string(&p).ok()
}

#[tauri::command]
fn save_assistant_history(data_json: String) -> Result<(), String> {
    let p = data_dir().join("assistant_history.json");
    let tmp = p.with_extension("json.tmp");
    fs::write(&tmp, data_json).map_err(|e| format!("Cannot write assistant history: {e}"))?;
    fs::rename(&tmp, &p).map_err(|e| format!("Cannot save assistant history: {e}"))?;
    Ok(())
}

#[tauri::command]
fn get_app_config() -> AppConfig {
    let mut cfg = load_app_config();
    if cfg.recordings_dir.as_deref().unwrap_or("").trim().is_empty() {
        cfg.recordings_dir = Some(vibe_root().to_string_lossy().to_string());
    }
    if cfg.data_dir.as_deref().unwrap_or("").trim().is_empty() {
        cfg.data_dir = Some(data_dir().to_string_lossy().to_string());
    }
    if cfg.self_name.as_deref().unwrap_or("").trim().is_empty() {
        cfg.self_name = Some(self_name());
    }
    if cfg.llm_base_url.as_deref().unwrap_or("").trim().is_empty() {
        cfg.llm_base_url = Some("http://localhost:11434/v1".to_string());
    }
    if cfg.llm_model.as_deref().unwrap_or("").trim().is_empty() {
        cfg.llm_model = Some("qwen2.5:7b".to_string());
    }
    cfg
}

#[tauri::command]
fn save_app_config(config: AppConfig) -> Result<(), String> {
    let path = config_file_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Cannot create config dir: {e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    let data = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    fs::write(&tmp, data).map_err(|e| format!("Cannot write config: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &path).map_err(|e| format!("Cannot save config: {e}"))?;
    Ok(())
}

fn expand_tilde(p: &str) -> PathBuf {
    if let Some(rest) = p.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(p)
}

fn vibe_root() -> PathBuf {
    if let Ok(env_dir) = std::env::var("WHO_SPOKE_RECORDINGS_DIR") {
        if !env_dir.trim().is_empty() {
            return expand_tilde(env_dir.trim());
        }
    }
    if let Some(cfg_dir) = load_app_config().recordings_dir.filter(|s| !s.trim().is_empty()) {
        return expand_tilde(cfg_dir.trim());
    }
    let docs = dirs::document_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join("Documents")))
        .unwrap_or_else(|| PathBuf::from("."));
    let primary = docs.join("WhoSpoke");
    let _ = fs::create_dir_all(&primary);
    primary
}

fn who_spoke_root() -> PathBuf {
    if let Ok(env_home) = std::env::var("WHO_SPOKE_HOME") {
        let p = expand_tilde(env_home.trim());
        if p.is_dir() {
            return p;
        }
    }
    if let Some(cfg_home) = load_app_config().who_spoke_home.filter(|s| !s.trim().is_empty()) {
        let p = expand_tilde(cfg_home.trim());
        if p.is_dir() {
            return p;
        }
    }
    // Check relative to executable (dev / local workspace)
    if let Ok(exe) = std::env::current_exe() {
        for anc in exe.ancestors() {
            if anc.join("who_spoke.py").is_file() {
                return anc.to_path_buf();
            }
        }
    }
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    for rel in ["Workspace/who-spoke-oss", "Workspace/who-spoke", "Library/Application Support/WhoSpoke"] {
        let c = home.join(rel);
        if c.join("who_spoke.py").is_file() {
            return c;
        }
    }
    home.join("Library/Application Support/WhoSpoke")
}

/// Find the bundled `Contents/Resources/runtime` directory inside `WhoSpoke.app` (if running from .dmg/.app).
fn bundled_runtime_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    // WhoSpoke.app/Contents/MacOS/who-spoke-app -> WhoSpoke.app/Contents/Resources/runtime
    let res = exe.parent()?.parent()?.join("Resources/runtime");
    if res.join("who_spoke.py").is_file() {
        Some(res)
    } else {
        None
    }
}

const RUNTIME_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Sync bundled scripts + compiled Swift recorder into `target_root` so standalone `.dmg` installs
/// work without `git clone` or Xcode Command Line Tools, and stay in sync across app upgrades.
fn sync_bundled_runtime(target_root: &Path) -> Result<(), String> {
    let Some(src) = bundled_runtime_dir() else {
        return Ok(());
    };
    fs::create_dir_all(target_root.join("recorder")).map_err(|e| e.to_string())?;
    fs::create_dir_all(target_root.join("scripts")).map_err(|e| e.to_string())?;
    fs::create_dir_all(target_root.join("data")).map_err(|e| e.to_string())?;

    let files = [
        "who_spoke.py",
        "transcribe_recording.py",
        "asr_sensevoice.py",
        "watch_vibe.py",
        "who-spoke",
        "who-spoke-watch",
        "recorder/who-spoke-recorder",
        "scripts/setup.sh",
    ];
    for rel in files {
        let from = src.join(rel);
        let to = target_root.join(rel);
        if from.is_file() {
            let _ = fs::copy(&from, &to);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = fs::metadata(&from) {
                    let _ = fs::set_permissions(&to, fs::Permissions::from_mode(meta.permissions().mode()));
                }
            }
        }
    }
    let ver_json = serde_json::json!({ "version": RUNTIME_VERSION });
    let _ = fs::write(target_root.join("runtime_version.json"), ver_json.to_string());
    Ok(())
}

fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return fs::metadata(path).map(|m| (m.permissions().mode() & 0o111) != 0).unwrap_or(false);
    }
    #[cfg(not(unix))]
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeStatus {
    ready: bool,
    has_python: bool,
    has_models: bool,
    has_recorder: bool,
    runtime_dir: String,
    installing: bool,
    log: String,
}

struct RuntimeInstallState(Mutex<(bool, String)>);

#[tauri::command]
fn check_runtime_status(install_state: tauri::State<'_, RuntimeInstallState>) -> RuntimeStatus {
    let root = who_spoke_root();
    // Auto-unpack or refresh bundled scripts/recorder when running from standalone .app on first launch or upgrade
    let needs_sync = !root.join("who_spoke.py").is_file()
        || fs::read_to_string(root.join("runtime_version.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .and_then(|v| v.get("version").and_then(|x| x.as_str()).map(str::to_string))
            .as_deref()
            != Some(RUNTIME_VERSION);
    if needs_sync && bundled_runtime_dir().is_some() {
        // Only overwrite runtime files if target is NOT a git working copy
        if !root.join(".git").exists() {
            let _ = sync_bundled_runtime(&root);
        }
    }

    let has_python = is_executable_file(&root.join(".venv/bin/python"))
        || is_executable_file(&root.join(".venv-mlx/bin/python"));
    let campplus_ok = fs::metadata(root.join("models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"))
        .map(|m| m.len() > 10_000_000)
        .unwrap_or(false);
    let seg_ok = fs::metadata(root.join("models/pyannote-segmentation-3-0/model.int8.onnx"))
        .map(|m| m.len() > 1_000_000)
        .unwrap_or(false);
    let has_models = campplus_ok && seg_ok;
    let has_recorder = is_executable_file(&root.join("recorder/who-spoke-recorder"));
    let (installing, log) = install_state
        .0
        .lock()
        .map(|g| g.clone())
        .unwrap_or((false, String::new()));

    RuntimeStatus {
        ready: has_python && has_models && has_recorder,
        has_python,
        has_models,
        has_recorder,
        runtime_dir: root.to_string_lossy().to_string(),
        installing,
        log,
    }
}

#[tauri::command]
async fn bootstrap_runtime(install_state: tauri::State<'_, RuntimeInstallState>) -> Result<String, String> {
    {
        let mut g = install_state.0.lock().map_err(|e| e.to_string())?;
        if g.0 {
            return Ok("Setup already in progress".to_string());
        }
        g.0 = true;
        g.1 = "Preparing local runtime directory…".to_string();
    }

    let root = who_spoke_root();
    sync_bundled_runtime(&root)?;
    let setup_script = root.join("scripts/setup.sh");
    if !setup_script.is_file() {
        if let Ok(mut g) = install_state.0.lock() {
            g.0 = false;
            g.1 = "setup.sh not found".to_string();
        }
        return Err(format!("setup.sh not found at {}", setup_script.display()));
    }

    let root_clone = root.clone();
    let out = tauri::async_runtime::spawn_blocking(move || {
        let path_env = format!(
            "{}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
            dirs::home_dir()
                .map(|h| h.join(".local/bin").to_string_lossy().to_string())
                .unwrap_or_default()
        );
        Command::new("/bin/bash")
            .arg(&setup_script)
            .current_dir(&root_clone)
            .env("PATH", path_env)
            .output()
            .map_err(|e| format!("Failed to run setup.sh: {e}"))
    })
    .await
    .map_err(|e| format!("Setup task failed: {e}"))?;

    match out {
        Ok(res) if res.status.success() => {
            let msg = String::from_utf8_lossy(&res.stdout).trim().to_string();
            if let Ok(mut g) = install_state.0.lock() {
                g.0 = false;
                g.1 = "Local runtime ready!".to_string();
            }
            Ok(msg)
        }
        Ok(res) => {
            let err = format!(
                "{}\n{}",
                String::from_utf8_lossy(&res.stdout),
                String::from_utf8_lossy(&res.stderr)
            )
            .trim()
            .to_string();
            if let Ok(mut g) = install_state.0.lock() {
                g.0 = false;
                g.1 = err.chars().take(300).collect();
            }
            Err(err)
        }
        Err(e) => {
            if let Ok(mut g) = install_state.0.lock() {
                g.0 = false;
                g.1 = e.clone();
            }
            Err(e)
        }
    }
}

fn data_dir() -> PathBuf {
    if let Ok(env_data) = std::env::var("WHO_SPOKE_DATA_DIR") {
        if !env_data.trim().is_empty() {
            let p = expand_tilde(env_data.trim());
            let _ = fs::create_dir_all(&p);
            return p;
        }
    }
    if let Some(cfg_data) = load_app_config().data_dir.filter(|s| !s.trim().is_empty()) {
        let p = expand_tilde(cfg_data.trim());
        let _ = fs::create_dir_all(&p);
        return p;
    }
    let p = who_spoke_root().join("data");
    let _ = fs::create_dir_all(&p);
    p
}

fn self_name() -> String {
    if let Ok(n) = std::env::var("WHO_SPOKE_SELF_NAME") {
        if !n.trim().is_empty() {
            return n.trim().to_string();
        }
    }
    load_app_config()
        .self_name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Me".to_string())
}

fn mlx_python_bin() -> PathBuf {
    let root = who_spoke_root();
    let mlx = root.join(".venv-mlx/bin/python");
    if mlx.is_file() {
        return mlx;
    }
    root.join(".venv/bin/python")
}

fn who_spoke_cmd() -> Command {
    let bin = who_spoke_root().join("who-spoke");
    let mut cmd = Command::new(&bin);
    cmd.env("WHO_SPOKE_DATA_DIR", data_dir())
        .env("WHO_SPOKE_RECORDINGS_DIR", vibe_root());
    cmd
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersonMeta {
    #[serde(default = "default_role")]
    role: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    notes: String,
}

impl Default for PersonMeta {
    fn default() -> Self {
        Self {
            role: default_role(),
            title: String::new(),
            notes: String::new(),
        }
    }
}

fn default_role() -> String {
    "stakeholder".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PeopleFile {
    #[serde(default = "default_ver")]
    version: u32,
    #[serde(default)]
    people: BTreeMap<String, PersonMeta>,
}

fn default_ver() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FollowUp {
    id: String,
    text: String,
    owner: String,
    done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct MeetingNotes {
    #[serde(default)]
    category_override: Option<String>,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    follow_ups: Vec<FollowUp>,
    #[serde(default)]
    ignored_speakers: Vec<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct MeetingNotesFile {
    #[serde(default = "default_ver")]
    version: u32,
    #[serde(default)]
    meetings: BTreeMap<String, MeetingNotes>,
}

#[derive(Debug, Clone, Deserialize)]
struct RawSegment {
    start: i64,
    stop: i64,
    #[serde(default)]
    text: String,
    speaker: Option<i32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTranscript {
    #[serde(default)]
    name: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    segments: Vec<RawSegment>,
    #[serde(default)]
    speaker_names: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ParticipantChip {
    speaker_id: i32,
    name: String,
    is_unknown: bool,
    is_ignored: bool,
    role: String,
    duration_sec: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MeetingSummary {
    folder_name: String,
    title: String,
    date: String,
    duration_sec: f64,
    category: String,
    category_override: Option<String>,
    participants: Vec<ParticipantChip>,
    unknown_count: usize,
    snippet: String,
    open_follow_ups: usize,
    has_summary: bool,
    audio_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnItem {
    speaker_id: Option<i32>,
    name: String,
    role: String,
    start: f64,
    stop: f64,
    text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MeetingDetail {
    summary_info: MeetingSummary,
    turns: Vec<TurnItem>,
    notes: MeetingNotes,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PersonMeetingRef {
    folder_name: String,
    title: String,
    date: String,
    category: String,
    duration_sec: f64,
    open_follow_ups: Vec<FollowUp>,
    summary: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct VoiceSampleInfo {
    source: String,
    speaker_ids: Vec<i32>,
    chunks: usize,
    duration_sec: f64,
    enrolled_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PersonProfile {
    name: String,
    role: String,
    title: String,
    notes: String,
    sample_count: usize,
    total_voice_sec: f64,
    voice_samples: Vec<VoiceSampleInfo>,
    meeting_count: usize,
    last_met: String,
    open_follow_ups_count: usize,
    meetings: Vec<PersonMeetingRef>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchHit {
    folder_name: String,
    meeting_title: String,
    date: String,
    category: String,
    speaker_name: String,
    role: String,
    start: f64,
    text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgyReply {
    reply: String,
    conversation_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WatchLastResult {
    #[serde(default)]
    folder: String,
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    matched: Vec<String>,
    #[serde(default)]
    unknown_count: usize,
    #[serde(default)]
    completed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WatchStatus {
    #[serde(default)]
    state: String,
    #[serde(default)]
    current_folder: Option<String>,
    #[serde(default)]
    progress: u32,
    #[serde(default)]
    message: String,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    last_result: Option<WatchLastResult>,
}

fn resolve_recording_dir(source: &str) -> Option<PathBuf> {
    let root = vibe_root();
    let direct = root.join(source);
    if direct.is_dir() && direct.join("transcript.vibe.json").is_file() {
        return Some(direct);
    }
    let mut all = Vec::new();
    collect_meeting_dirs(&root, &root, 0, &mut all);
    for d in all {
        if d.file_name().and_then(|s| s.to_str()) == Some(source) {
            return Some(d);
        }
    }
    None
}

#[tauri::command]
async fn get_voice_sample_clip(source: String, speaker_ids: Vec<i32>) -> Result<String, String> {
    use base64::Engine;
    if speaker_ids.is_empty() {
        return Err("No speaker IDs provided".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let rec_dir = resolve_recording_dir(&source)
            .ok_or_else(|| format!("Recording folder not found for '{source}'"))?;
        let spk_arg = speaker_ids
            .iter()
            .map(|id| id.to_string())
            .collect::<Vec<_>>()
            .join(",");

        let cache_dir = data_dir().join("voiceprint_clips");
        fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
        let safe_key: String = format!("{source}__spk_{spk_arg}")
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
            .collect();
        let clip_path = cache_dir.join(format!("{safe_key}.wav"));

        if !clip_path.is_file() {
            let out = who_spoke_cmd()
                .args([
                    "clip",
                    &rec_dir.to_string_lossy(),
                    "--speaker",
                    &spk_arg,
                    "--out",
                    &clip_path.to_string_lossy(),
                    "--sec",
                    "60",
                ])
                .output()
                .map_err(|e| format!("Failed to extract voice clip: {e}"))?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
        }

        let bytes = fs::read(&clip_path).map_err(|e| format!("Read clip failed: {e}"))?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        Ok(format!("data:audio/wav;base64,{b64}"))
    })
    .await
    .map_err(|e| format!("Clip task failed: {e}"))?
}

#[tauri::command]
fn get_watch_status() -> WatchStatus {
    let p = data_dir().join("watch_status.json");
    if let Ok(raw) = fs::read_to_string(&p) {
        if let Ok(s) = serde_json::from_str::<WatchStatus>(&raw) {
            return s;
        }
    }
    WatchStatus {
        state: "idle".to_string(),
        current_folder: None,
        progress: 0,
        message: "Watcher idle".to_string(),
        updated_at: String::new(),
        last_result: None,
    }
}

fn load_people_file() -> PeopleFile {
    let p = data_dir().join("people.json");
    fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_people_file(file: &PeopleFile) -> Result<(), String> {
    let p = data_dir().join("people.json");
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = p.with_extension("json.tmp");
    let raw = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
    fs::write(&tmp, raw).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
    Ok(())
}

fn load_notes_file() -> MeetingNotesFile {
    let p = data_dir().join("meeting_notes.json");
    fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_notes_file(file: &MeetingNotesFile) -> Result<(), String> {
    let p = data_dir().join("meeting_notes.json");
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = p.with_extension("json.tmp");
    let raw = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
    fs::write(&tmp, raw).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
    Ok(())
}

fn find_audio(dir: &Path) -> Option<String> {
    for ext in AUDIO_EXTS {
        let p = dir.join(format!("audio.{ext}"));
        if p.is_file() {
            return Some(p.to_string_lossy().to_string());
        }
    }
    None
}

fn parse_date(folder_name: &str, created_at: &str) -> String {
    let trimmed = folder_name.strip_prefix("WhoSpoke-").unwrap_or(folder_name);
    // Try YYYY-MM-DD_HHMM prefix first
    if trimmed.len() >= 15
        && trimmed.as_bytes()[4] == b'-'
        && trimmed.as_bytes()[7] == b'-'
        && trimmed.as_bytes()[10] == b'_'
    {
        let date = &trimmed[0..10];
        let hh = &trimmed[11..13];
        let mm = &trimmed[13..15];
        if hh.chars().all(|c| c.is_ascii_digit()) && mm.chars().all(|c| c.is_ascii_digit()) {
            return format!("{date} {hh}:{mm}");
        }
    }
    if created_at.len() >= 16 {
        return created_at[0..16].replace('T', " ");
    }
    folder_name.chars().take(16).collect()
}

fn classify_meeting(participants: &[ParticipantChip], override_cat: Option<&String>) -> String {
    if let Some(cat) = override_cat {
        if !cat.trim().is_empty() {
            return cat.clone();
        }
    }
    let known: Vec<&ParticipantChip> = participants.iter().filter(|p| !p.is_unknown).collect();
    if known.iter().any(|p| p.role == "personal") {
        return "personal".to_string();
    }
    let others: Vec<&ParticipantChip> = known.iter().copied().filter(|p| p.role != "self").collect();
    let unique_other_names: Vec<&str> = {
        let mut v: Vec<&str> = others.iter().map(|p| p.name.as_str()).collect();
        v.sort();
        v.dedup();
        v
    };
    if unique_other_names.len() == 1 {
        let role = others[0].role.as_str();
        return match role {
            "direct_report" => "team_1on1".to_string(),
            "peer_leader" => "peer_sync".to_string(),
            "product" => "product_sync".to_string(),
            _ => "cross_team".to_string(),
        };
    }
    if unique_other_names.len() >= 2 {
        if others.iter().any(|p| p.role == "product") && !others.iter().any(|p| p.role == "stakeholder") {
            return "product_sync".to_string();
        }
        return "cross_team".to_string();
    }
    "other".to_string()
}

fn build_meeting_summary(
    root: &Path,
    dir: &Path,
    transcript: &RawTranscript,
    people: &PeopleFile,
    notes_file: &MeetingNotesFile,
) -> MeetingSummary {
    let rel_path = dir
        .strip_prefix(root)
        .unwrap_or(dir)
        .to_string_lossy()
        .to_string();
    let leaf_name = dir
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| rel_path.clone());

    let mut dur_by_spk: BTreeMap<i32, f64> = BTreeMap::new();
    let mut max_stop = 0.0f64;
    let mut snippet_parts: Vec<String> = Vec::new();
    for seg in &transcript.segments {
        let s = seg.start as f64 / 100.0;
        let e = seg.stop as f64 / 100.0;
        if e > max_stop {
            max_stop = e;
        }
        if let Some(spk) = seg.speaker {
            *dur_by_spk.entry(spk).or_insert(0.0) += (e - s).max(0.0);
        }
        let t = seg.text.trim();
        if !t.is_empty() && snippet_parts.len() < 3 {
            snippet_parts.push(t.to_string());
        }
    }

    let notes = notes_file.meetings.get(&rel_path);
    let mut participants: Vec<ParticipantChip> = dur_by_spk
        .into_iter()
        .map(|(spk, dur)| {
            let named = transcript
                .speaker_names
                .get(&spk.to_string())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty() && !s.starts_with("Unknown"));
            let (name, is_unknown, role) = match named {
                Some(n) => {
                    let role = people
                        .people
                        .get(&n)
                        .map(|m| m.role.clone())
                        .unwrap_or_else(|| "stakeholder".to_string());
                    (n, false, role)
                }
                None => (format!("Speaker {}", spk + 1), true, "unknown".to_string()),
            };
            let is_ignored = is_unknown && notes.is_some_and(|n| n.ignored_speakers.contains(&spk));
            ParticipantChip {
                speaker_id: spk,
                name,
                is_unknown,
                is_ignored,
                role,
                duration_sec: (dur * 10.0).round() / 10.0,
            }
        })
        .collect();
    participants.sort_by(|a, b| b.duration_sec.partial_cmp(&a.duration_sec).unwrap_or(std::cmp::Ordering::Equal));

    let unknown_count = participants
        .iter()
        .filter(|p| p.is_unknown && !p.is_ignored && p.duration_sec >= 10.0)
        .count();
    let category = classify_meeting(&participants, notes.and_then(|n| n.category_override.as_ref()));
    let open_follow_ups = notes
        .map(|n| n.follow_ups.iter().filter(|f| !f.done).count())
        .unwrap_or(0);
    let has_summary = notes.is_some_and(|n| !n.summary.trim().is_empty());

    let title = if !transcript.name.trim().is_empty() {
        transcript.name.trim().to_string()
    } else {
        leaf_name.clone()
    };

    let mut snippet = snippet_parts.join(" ");
    if snippet.chars().count() > 140 {
        snippet = snippet.chars().take(140).collect::<String>() + "…";
    }

    MeetingSummary {
        folder_name: rel_path,
        title,
        date: parse_date(&leaf_name, &transcript.created_at),
        duration_sec: (max_stop * 10.0).round() / 10.0,
        category,
        category_override: notes.and_then(|n| n.category_override.clone()),
        participants,
        unknown_count,
        snippet,
        open_follow_ups,
        has_summary,
        audio_path: find_audio(dir),
    }
}

fn collect_meeting_dirs(root: &Path, dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if name.starts_with('.') || name == "_Test" {
            continue;
        }
        if p.join("transcript.vibe.json").is_file() {
            out.push(p);
        } else {
            collect_meeting_dirs(root, &p, depth + 1, out);
        }
    }
}

fn scan_all_meetings(people: &PeopleFile, notes_file: &MeetingNotesFile) -> Vec<(PathBuf, RawTranscript, MeetingSummary)> {
    let root = vibe_root();
    let mut dirs = Vec::new();
    collect_meeting_dirs(&root, &root, 0, &mut dirs);

    let mut out = Vec::new();
    for dir in dirs {
        let t_path = dir.join("transcript.vibe.json");
        let Ok(raw) = fs::read_to_string(&t_path) else {
            continue;
        };
        let Ok(transcript) = serde_json::from_str::<RawTranscript>(&raw) else {
            continue;
        };
        if transcript.segments.is_empty() {
            continue;
        }
        let summary = build_meeting_summary(&root, &dir, &transcript, people, notes_file);
        out.push((dir, transcript, summary));
    }
    out.sort_by(|a, b| b.2.date.cmp(&a.2.date));
    out
}

#[tauri::command]
fn list_meetings() -> Vec<MeetingSummary> {
    let people = load_people_file();
    let notes = load_notes_file();
    scan_all_meetings(&people, &notes)
        .into_iter()
        .map(|(_, _, s)| s)
        .collect()
}

#[tauri::command]
fn get_meeting_detail(folder_name: String) -> Result<MeetingDetail, String> {
    if folder_name.contains("..") {
        return Err("Invalid meeting folder".to_string());
    }
    let root = vibe_root();
    let dir = root.join(&folder_name);
    let t_path = dir.join("transcript.vibe.json");
    let raw = fs::read_to_string(&t_path).map_err(|e| format!("Cannot read transcript: {e}"))?;
    let transcript: RawTranscript = serde_json::from_str(&raw).map_err(|e| format!("Invalid JSON: {e}"))?;
    let people = load_people_file();
    let notes_file = load_notes_file();
    let summary_info = build_meeting_summary(&root, &dir, &transcript, &people, &notes_file);
    let notes = notes_file.meetings.get(&folder_name).cloned().unwrap_or_default();

    // Merge consecutive turns by the same resolved speaker
    let mut turns: Vec<TurnItem> = Vec::new();
    for seg in &transcript.segments {
        let text = seg.text.trim();
        if text.is_empty() {
            continue;
        }
        let start = seg.start as f64 / 100.0;
        let stop = seg.stop as f64 / 100.0;
        let (name, role) = match seg.speaker {
            Some(spk) => {
                let resolved = transcript
                    .speaker_names
                    .get(&spk.to_string())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty() && !s.starts_with("Unknown"));
                match resolved {
                    Some(n) => {
                        let r = people
                            .people
                            .get(&n)
                            .map(|m| m.role.clone())
                            .unwrap_or_else(|| "stakeholder".to_string());
                        (n, r)
                    }
                    None => (format!("Speaker {}", spk + 1), "unknown".to_string()),
                }
            }
            None => ("Speaker".to_string(), "unknown".to_string()),
        };

        if let Some(last) = turns.last_mut() {
            if last.name == name && last.speaker_id == seg.speaker {
                last.stop = last.stop.max(stop);
                last.text.push(' ');
                last.text.push_str(text);
                continue;
            }
        }
        turns.push(TurnItem {
            speaker_id: seg.speaker,
            name,
            role,
            start,
            stop,
            text: text.to_string(),
        });
    }

    Ok(MeetingDetail {
        summary_info,
        turns,
        notes,
    })
}

#[tauri::command]
fn save_meeting_notes(folder_name: String, notes: MeetingNotes) -> Result<(), String> {
    let mut file = load_notes_file();
    file.meetings.insert(folder_name, notes);
    save_notes_file(&file)
}

#[tauri::command]
fn delete_meeting(folder_name: String) -> Result<(), String> {
    let trimmed = folder_name.trim();
    if trimmed.is_empty() || trimmed.contains("..") {
        return Err("Invalid meeting folder".to_string());
    }
    let root = vibe_root();
    let target = root.join(trimmed);
    let canon_root = fs::canonicalize(&root).map_err(|e| format!("Vibe root error: {e}"))?;
    let canon_target = fs::canonicalize(&target).map_err(|e| format!("Meeting folder not found: {e}"))?;
    if !canon_target.starts_with(&canon_root) || canon_target == canon_root {
        return Err("Refusing to delete path outside Vibe folder".to_string());
    }
    fs::remove_dir_all(&canon_target).map_err(|e| format!("Failed to delete meeting: {e}"))?;

    let mut notes = load_notes_file();
    if notes.meetings.remove(trimmed).is_some() {
        let _ = save_notes_file(&notes);
    }
    Ok(())
}

#[tauri::command]
fn list_people() -> Vec<PersonProfile> {
    let people_file = load_people_file();
    let notes_file = load_notes_file();
    let meetings = scan_all_meetings(&people_file, &notes_file);

    // Load voiceprints.json for sample counts
    let vp_path = data_dir().join("voiceprints.json");
    let vp_val: serde_json::Value = fs::read_to_string(&vp_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(serde_json::Value::Null);
    let vp_speakers = vp_val.get("speakers").and_then(|v| v.as_object());

    let mut all_names: Vec<String> = people_file.people.keys().cloned().collect();
    if let Some(obj) = vp_speakers {
        for k in obj.keys() {
            if !all_names.contains(k) {
                all_names.push(k.clone());
            }
        }
    }
    for (_, _, m) in &meetings {
        for p in &m.participants {
            if !p.is_unknown && !all_names.contains(&p.name) {
                all_names.push(p.name.clone());
            }
        }
    }
    all_names.sort();

    all_names
        .into_iter()
        .map(|name| {
            let meta = people_file.people.get(&name).cloned().unwrap_or_default();
            let voice_samples: Vec<VoiceSampleInfo> = vp_speakers
                .and_then(|obj| obj.get(&name))
                .and_then(|e| e.get("samples"))
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|s| VoiceSampleInfo {
                            source: s.get("source").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                            speaker_ids: s
                                .get("speakerIds")
                                .and_then(|x| x.as_array())
                                .map(|ids| ids.iter().filter_map(|i| i.as_i64().map(|n| n as i32)).collect())
                                .unwrap_or_default(),
                            chunks: s.get("chunks").and_then(|x| x.as_u64()).unwrap_or(0) as usize,
                            duration_sec: s.get("durationSec").and_then(|x| x.as_f64()).unwrap_or(0.0),
                            enrolled_at: s.get("enrolledAt").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let sample_count = voice_samples.len();
            let total_voice_sec = (voice_samples.iter().map(|s| s.duration_sec).sum::<f64>() * 10.0).round() / 10.0;

            let mut person_meetings: Vec<PersonMeetingRef> = Vec::new();
            let mut open_fu_count = 0usize;
            for (_, _, m) in &meetings {
                if m.participants.iter().any(|p| !p.is_unknown && p.name == name) {
                    let n = notes_file.meetings.get(&m.folder_name);
                    let open_fus: Vec<FollowUp> = n
                        .map(|mn| mn.follow_ups.iter().filter(|f| !f.done).cloned().collect())
                        .unwrap_or_default();
                    open_fu_count += open_fus.len();
                    person_meetings.push(PersonMeetingRef {
                        folder_name: m.folder_name.clone(),
                        title: m.title.clone(),
                        date: m.date.clone(),
                        category: m.category.clone(),
                        duration_sec: m.duration_sec,
                        open_follow_ups: open_fus,
                        summary: n.map(|mn| mn.summary.clone()).unwrap_or_default(),
                    });
                }
            }
            let last_met = person_meetings.first().map(|m| m.date.clone()).unwrap_or_default();
            PersonProfile {
                name,
                role: meta.role,
                title: meta.title,
                notes: meta.notes,
                sample_count,
                total_voice_sec,
                voice_samples,
                meeting_count: person_meetings.len(),
                last_met,
                open_follow_ups_count: open_fu_count,
                meetings: person_meetings,
            }
        })
        .collect()
}

#[tauri::command]
fn update_person(name: String, role: String, title: String, notes: String) -> Result<(), String> {
    let mut file = load_people_file();
    let clean_role = if role.trim().is_empty() { default_role() } else { role.trim().to_string() };
    file.people.insert(
        name.trim().to_string(),
        PersonMeta {
            role: clean_role,
            title,
            notes,
        },
    );
    save_people_file(&file)
}

#[tauri::command]
fn rename_person(old_name: String, new_name: String) -> Result<(), String> {
    let old_k = old_name.trim().to_string();
    let new_k = new_name.trim().to_string();
    if old_k.is_empty() || new_k.is_empty() || old_k == new_k {
        return Err("New name must be non-empty and different".to_string());
    }

    // 1. Update people.json (merge if target exists)
    let mut pf = load_people_file();
    if let Some(old_meta) = pf.people.remove(&old_k) {
        pf.people.entry(new_k.clone()).or_insert(old_meta);
        save_people_file(&pf)?;
    }

    // 2. Rename/merge in voiceprints.json via who-spoke CLI
    let _ = who_spoke_cmd().args(["rename", &old_k, &new_k]).output();

    // 3. Update speakerNames across all Vibe transcripts
    let root = vibe_root();
    let mut dirs = Vec::new();
    collect_meeting_dirs(&root, &root, 0, &mut dirs);
    for dir in dirs {
        let t_path = dir.join("transcript.vibe.json");
        let Ok(raw) = fs::read_to_string(&t_path) else { continue };
        let Ok(mut val) = serde_json::from_str::<serde_json::Value>(&raw) else { continue };
        let mut changed = false;
        if let Some(map) = val.get_mut("speakerNames").and_then(|v| v.as_object_mut()) {
            for (_k, v) in map.iter_mut() {
                if v.as_str() == Some(old_k.as_str()) {
                    *v = serde_json::Value::String(new_k.clone());
                    changed = true;
                }
            }
        }
        if changed {
            let tmp = t_path.with_extension("json.tmp");
            if let Ok(serialized) = serde_json::to_string_pretty(&val) {
                if fs::write(&tmp, serialized).is_ok() {
                    let _ = fs::rename(&tmp, &t_path);
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn dismiss_unknown_speaker(folder_name: String, speaker_id: i32) -> Result<(), String> {
    let mut notes_file = load_notes_file();
    let entry = notes_file.meetings.entry(folder_name).or_default();
    if !entry.ignored_speakers.contains(&speaker_id) {
        entry.ignored_speakers.push(speaker_id);
        save_notes_file(&notes_file)?;
    }
    Ok(())
}

#[tauri::command]
fn delete_person(name: String) -> Result<(), String> {
    let target = name.trim().to_string();
    if target.is_empty() {
        return Err("Name cannot be empty".to_string());
    }

    // 1. Remove from people.json
    let mut pf = load_people_file();
    if pf.people.remove(&target).is_some() {
        save_people_file(&pf)?;
    }

    // 2. Remove from local voiceprints.json via who-spoke CLI
    let _ = who_spoke_cmd().args(["remove", &target]).output();

    // 3. Remove from speakerNames across Vibe transcripts and mark those speaker IDs ignored
    //    so the deleted role does not bounce back into Unknown Speakers
    let root = vibe_root();
    let mut dirs = Vec::new();
    collect_meeting_dirs(&root, &root, 0, &mut dirs);
    let mut notes_file = load_notes_file();
    let mut notes_changed = false;

    for dir in dirs {
        let t_path = dir.join("transcript.vibe.json");
        let Ok(raw) = fs::read_to_string(&t_path) else { continue };
        let Ok(mut val) = serde_json::from_str::<serde_json::Value>(&raw) else { continue };
        let mut removed_ids: Vec<i32> = Vec::new();
        if let Some(map) = val.get_mut("speakerNames").and_then(|v| v.as_object_mut()) {
            let keys_to_remove: Vec<String> = map
                .iter()
                .filter_map(|(k, v)| if v.as_str() == Some(target.as_str()) { Some(k.clone()) } else { None })
                .collect();
            for k in keys_to_remove {
                map.remove(&k);
                if let Ok(id) = k.parse::<i32>() {
                    removed_ids.push(id);
                }
            }
        }
        if !removed_ids.is_empty() {
            let tmp = t_path.with_extension("json.tmp");
            if let Ok(serialized) = serde_json::to_string_pretty(&val) {
                if fs::write(&tmp, serialized).is_ok() {
                    let _ = fs::rename(&tmp, &t_path);
                }
            }
            let rel_path = dir.strip_prefix(&root).unwrap_or(&dir).to_string_lossy().to_string();
            let entry = notes_file.meetings.entry(rel_path).or_default();
            for id in removed_ids {
                if !entry.ignored_speakers.contains(&id) {
                    entry.ignored_speakers.push(id);
                    notes_changed = true;
                }
            }
        }
    }
    if notes_changed {
        save_notes_file(&notes_file)?;
    }
    Ok(())
}

#[tauri::command]
fn delete_voice_sample(name: String, source: String) -> Result<(), String> {
    let vp_path = data_dir().join("voiceprints.json");
    let raw = fs::read_to_string(&vp_path).map_err(|e| format!("Cannot read voiceprints.json: {e}"))?;
    let mut val: serde_json::Value = serde_json::from_str(&raw).map_err(|e| format!("Invalid JSON: {e}"))?;

    if let Some(speakers) = val.get_mut("speakers").and_then(|v| v.as_object_mut()) {
        let mut remove_speaker = false;
        if let Some(entry) = speakers.get_mut(&name) {
            if let Some(samples) = entry.get_mut("samples").and_then(|v| v.as_array_mut()) {
                samples.retain(|s| s.get("source").and_then(|x| x.as_str()) != Some(source.as_str()));
                if samples.is_empty() {
                    remove_speaker = true;
                }
            }
        }
        if remove_speaker {
            speakers.remove(&name);
        }
    }

    let tmp = vp_path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(&val).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &vp_path).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn assign_speaker(folder_name: String, speaker_id: i32, name: String, enroll: bool) -> Result<(), String> {
    if folder_name.contains("..") {
        return Err("Invalid meeting folder".to_string());
    }
    let dir = vibe_root().join(&folder_name);
    let t_path = dir.join("transcript.vibe.json");
    let raw = fs::read_to_string(&t_path).map_err(|e| e.to_string())?;
    let mut val: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let trimmed = name.trim().to_string();

    if let Some(obj) = val.as_object_mut() {
        let names = obj
            .entry("speakerNames")
            .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
        if let Some(map) = names.as_object_mut() {
            if trimmed.is_empty() {
                map.remove(&speaker_id.to_string());
            } else {
                map.insert(speaker_id.to_string(), serde_json::Value::String(trimmed.clone()));
            }
        }
    }
    let tmp = t_path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(&val).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &t_path).map_err(|e| e.to_string())?;

    if !trimmed.is_empty() {
        let mut notes_file = load_notes_file();
        if let Some(entry) = notes_file.meetings.get_mut(&folder_name) {
            let before = entry.ignored_speakers.len();
            entry.ignored_speakers.retain(|&id| id != speaker_id);
            if entry.ignored_speakers.len() != before {
                let _ = save_notes_file(&notes_file);
            }
        }
    }

    if enroll && !trimmed.is_empty() {
        let out = who_spoke_cmd()
            .args(["enroll", &dir.to_string_lossy(), "--speaker", &speaker_id.to_string(), "--name", &trimmed])
            .output()
            .map_err(|e| format!("Failed to run who-spoke enroll: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).to_string());
        }
    }
    Ok(())
}

#[tauri::command]
fn retranscribe_meeting(folder_name: String, language: String, engine: Option<String>) -> Result<(), String> {
    if folder_name.trim().is_empty() || folder_name.contains("..") {
        return Err("Invalid meeting folder".to_string());
    }
    let dir = vibe_root().join(folder_name.trim());
    if !dir.is_dir() {
        return Err(format!("Meeting folder not found: {}", dir.display()));
    }
    let eng = match engine.as_deref().unwrap_or("mlx-whisper") {
        "parakeet" => "parakeet",
        _ => "mlx-whisper",
    };
    let lang = {
        let l = language.trim().to_lowercase();
        if l.is_empty() { "auto".to_string() } else { l }
    };

    let root = who_spoke_root();
    let py = mlx_python_bin();
    let script = root.join("transcribe_recording.py");
    Command::new(&py)
        .args([
            &script.to_string_lossy().to_string(),
            &dir.to_string_lossy().to_string(),
            "--retranscribe",
            "--language",
            &lang,
            "--engine",
            eng,
            "--self-name",
            &self_name(),
        ])
        .current_dir(&root)
        .env("WHO_SPOKE_DATA_DIR", data_dir())
        .env("WHO_SPOKE_RECORDINGS_DIR", vibe_root())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to start re-transcription: {e}"))?;
    Ok(())
}

#[tauri::command]
fn identify_meeting(folder_name: String) -> Result<String, String> {
    let dir = vibe_root().join(&folder_name);
    let out = who_spoke_cmd()
        .args(["identify", &dir.to_string_lossy(), "--export-md", "--write-vibe-json"])
        .output()
        .map_err(|e| format!("Failed to run who-spoke identify: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

#[tauri::command]
fn search_meetings(query: String, speaker_filter: Option<String>, category_filter: Option<String>) -> Vec<SearchHit> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Vec::new();
    }
    let people = load_people_file();
    let notes = load_notes_file();
    let meetings = scan_all_meetings(&people, &notes);
    let mut hits = Vec::new();

    for (_, transcript, summary) in meetings {
        if let Some(ref cf) = category_filter {
            if !cf.is_empty() && cf != "all" && summary.category != *cf {
                continue;
            }
        }
        for seg in &transcript.segments {
            let text = seg.text.trim();
            if !text.to_lowercase().contains(&q) {
                continue;
            }
            let (speaker_name, role) = match seg.speaker {
                Some(spk) => {
                    let n = transcript
                        .speaker_names
                        .get(&spk.to_string())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| format!("Speaker {}", spk + 1));
                    let r = people
                        .people
                        .get(&n)
                        .map(|m| m.role.clone())
                        .unwrap_or_else(|| "unknown".to_string());
                    (n, r)
                }
                None => ("Speaker".to_string(), "unknown".to_string()),
            };
            if let Some(ref sf) = speaker_filter {
                if !sf.is_empty() && sf != "all" && speaker_name != *sf {
                    continue;
                }
            }
            hits.push(SearchHit {
                folder_name: summary.folder_name.clone(),
                meeting_title: summary.title.clone(),
                date: summary.date.clone(),
                category: summary.category.clone(),
                speaker_name,
                role,
                start: seg.start as f64 / 100.0,
                text: text.to_string(),
            });
            if hits.len() >= 100 {
                return hits;
            }
        }
    }
    hits
}

fn find_local_bin(name: &str) -> Option<PathBuf> {
    let candidates = [
        dirs::home_dir().map(|h| h.join(".local/bin").join(name)),
        Some(PathBuf::from("/usr/local/bin").join(name)),
        Some(PathBuf::from("/opt/homebrew/bin").join(name)),
    ];
    for c in candidates.into_iter().flatten() {
        if c.is_file() {
            return Some(c);
        }
    }
    None
}

#[tauri::command]
async fn transcribe_voice(audio_base64: String) -> Result<String, String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(audio_base64.trim())
        .map_err(|e| format!("Invalid audio base64: {e}"))?;

    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let root = who_spoke_root();
        let py = root.join(".venv/bin/python");
        let script = root.join("asr_sensevoice.py");
        let tmp_wav = std::env::temp_dir().join(format!("who_spoke_asr_{}.wav", chrono::Utc::now().timestamp_millis()));
        fs::write(&tmp_wav, &bytes).map_err(|e| format!("Write temp wav failed: {e}"))?;

        let out = Command::new(&py)
            .arg(&script)
            .arg(&tmp_wav)
            .output()
            .map_err(|e| format!("Failed to invoke SenseVoice ASR: {e}"))?;
        let _ = fs::remove_file(&tmp_wav);

        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(format!("ASR error: {}", err.trim()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    })
    .await
    .map_err(|e| format!("ASR task failed: {e}"))?
}

#[tauri::command]
async fn ask_assistant(
    engine: String,
    prompt: String,
    conversation_id: Option<String>,
    active_meeting: Option<String>,
    include_people_context: Option<bool>,
) -> Result<AgyReply, String> {
    let trimmed = prompt.trim().to_string();
    if trimmed.is_empty() {
        return Err("Prompt cannot be empty".to_string());
    }
    let eng = engine.trim().to_lowercase();
    let include_people = include_people_context.unwrap_or(false);

    tauri::async_runtime::spawn_blocking(move || -> Result<AgyReply, String> {
        let root = who_spoke_root();
        let vibe_dir = vibe_root();
        let cfg = load_app_config();

        // Direct OpenAI-compatible HTTP API (Ollama, LM Studio, OpenAI, OpenRouter, etc.)
        if eng == "api" {
            let base = cfg
                .llm_base_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("http://localhost:11434/v1")
                .trim_end_matches('/');
            let model = cfg
                .llm_model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("qwen2.5:7b");
            let api_key = cfg.llm_api_key.as_deref().map(str::trim).unwrap_or("");

            // Build minimal context: active meeting transcript only by default; People Hub only when explicitly opted in
            let mut ctx = String::from("You are the WhoSpoke Meeting Assistant. Answer concisely in Markdown.\n");
            if include_people {
                let people_file = load_people_file();
                if !people_file.people.is_empty() {
                    ctx.push_str("\nPeople Hub (explicitly shared by user):\n");
                    for (name, meta) in &people_file.people {
                        ctx.push_str(&format!("- {} ({}) {}\n", name, meta.role, meta.title));
                    }
                }
            }
            if let Some(folder) = active_meeting.as_deref().filter(|s| !s.is_empty()) {
                if let Ok(detail) = get_meeting_detail(folder.to_string()) {
                    ctx.push_str(&format!(
                        "\nSelected Meeting: {} ({})\n",
                        detail.summary_info.title, detail.summary_info.date
                    ));
                    if !detail.notes.summary.trim().is_empty() {
                        ctx.push_str(&format!("Summary: {}\n", detail.notes.summary.trim()));
                    }
                    ctx.push_str("Transcript:\n");
                    let mut chars = 0usize;
                    for t in &detail.turns {
                        let line = format!("[{:.0}s] {}: {}\n", t.start, t.name, t.text);
                        if chars + line.len() > 14000 {
                            ctx.push_str("...(truncated)\n");
                            break;
                        }
                        chars += line.len();
                        ctx.push_str(&line);
                    }
                }
            }

            let is_anthropic = base.contains("api.anthropic.com");
            let (url, body) = if is_anthropic {
                let payload = serde_json::json!({
                    "model": model,
                    "max_tokens": 4096,
                    "system": ctx,
                    "messages": [{ "role": "user", "content": trimmed }]
                });
                (format!("{base}/messages"), serde_json::to_string(&payload).map_err(|e| e.to_string())?)
            } else {
                let payload = serde_json::json!({
                    "model": model,
                    "messages": [
                        { "role": "system", "content": ctx },
                        { "role": "user", "content": trimmed }
                    ],
                    "stream": false
                });
                (format!("{base}/chat/completions"), serde_json::to_string(&payload).map_err(|e| e.to_string())?)
            };

            // Write auth headers to a 0600 temp file so the API key never appears in `ps aux`
            let mut hdr_lines = vec!["Content-Type: application/json".to_string()];
            if is_anthropic {
                if !api_key.is_empty() {
                    hdr_lines.push(format!("x-api-key: {api_key}"));
                }
                hdr_lines.push("anthropic-version: 2023-06-01".to_string());
            } else if !api_key.is_empty() {
                hdr_lines.push(format!("Authorization: Bearer {api_key}"));
            }
            let hdr_path = std::env::temp_dir().join(format!(
                "whospoke_hdr_{}_{}.txt",
                std::process::id(),
                chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
            ));
            fs::write(&hdr_path, hdr_lines.join("\n") + "\n")
                .map_err(|e| format!("Failed to prepare headers: {e}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&hdr_path, fs::Permissions::from_mode(0o600));
            }

            let mut c = Command::new("/usr/bin/curl");
            c.args([
                "-sS",
                "--max-time",
                "120",
                "-X",
                "POST",
                "-H",
                &format!("@{}", hdr_path.to_string_lossy()),
                "--data-binary",
                "@-",
                &url,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

            let child_res = c.spawn().map_err(|e| format!("Failed to call curl: {e}"));
            let out_res = match child_res {
                Ok(mut child) => {
                    if let Some(mut stdin) = child.stdin.take() {
                        let _ = stdin.write_all(body.as_bytes());
                    }
                    child.wait_with_output().map_err(|e| format!("API request failed: {e}"))
                }
                Err(e) => Err(e),
            };
            let _ = fs::remove_file(&hdr_path);
            let out = out_res?;
            if !out.status.success() {
                let err = String::from_utf8_lossy(&out.stderr);
                return Err(format!("Cannot reach {url}. Is Ollama running or API URL valid? ({})", err.trim()));
            }
            let raw = String::from_utf8_lossy(&out.stdout);
            let v: serde_json::Value = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid API JSON from {url}: {e} ({})", raw.chars().take(200).collect::<String>()))?;
            if let Some(err_msg) = v.get("error").and_then(|e| e.get("message").or(Some(e))) {
                return Err(format!("API error: {err_msg}"));
            }
            let reply = if is_anthropic {
                v.get("content")
                    .and_then(|c| c.get(0))
                    .and_then(|c| c.get("text"))
                    .and_then(|s| s.as_str())
                    .map(|s| s.trim().to_string())
                    .unwrap_or_else(|| raw.trim().to_string())
            } else {
                v.get("choices")
                    .and_then(|c| c.get(0))
                    .and_then(|c| c.get("message"))
                    .and_then(|m| m.get("content"))
                    .and_then(|s| s.as_str())
                    .map(|s| s.trim().to_string())
                    .unwrap_or_else(|| raw.trim().to_string())
            };
            return Ok(AgyReply {
                reply,
                conversation_id: None,
            });
        }

        let wrapper = &cfg.assistant_wrapper;

        let build_wrapped = |bin_path: &Path| -> Command {
            if let Some((first, rest)) = wrapper.split_first() {
                let mut c = Command::new(first);
                c.args(rest);
                c.arg(bin_path);
                c
            } else {
                Command::new(bin_path)
            }
        };

        let full_prompt = if conversation_id.is_none() {
            match active_meeting.as_deref().filter(|s| !s.is_empty()) {
                Some(m) => format!(
                    "You are the local WhoSpoke Manager Assistant. Workspace: {} (CLI ./who-spoke, data dir: {}). Recordings: {}. Currently selected meeting: {}. Be concise and execute local management actions directly when asked.\n\nUser request: {}",
                    root.display(),
                    data_dir().display(),
                    vibe_dir.display(),
                    m,
                    trimmed
                ),
                None => format!(
                    "You are the local WhoSpoke Manager Assistant. Workspace: {} (CLI ./who-spoke, data dir: {}). Recordings: {}. Be concise and execute local management actions directly when asked.\n\nUser request: {}",
                    root.display(),
                    data_dir().display(),
                    vibe_dir.display(),
                    trimmed
                ),
            }
        } else {
            trimmed
        };

        let path_env = format!(
            "{}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
            dirs::home_dir()
                .map(|h| h.join(".local/bin").to_string_lossy().to_string())
                .unwrap_or_default()
        );

        let auto_approve = cfg.cli_auto_approve;
        let mut cmd = match eng.as_str() {
            "agy" => {
                let agy_bin = find_local_bin("agy").unwrap_or_else(|| PathBuf::from("agy"));
                let mut c = build_wrapped(&agy_bin);
                if auto_approve {
                    c.arg("--dangerously-skip-permissions");
                }
                c.args([
                    "--add-dir",
                    &vibe_dir.to_string_lossy(),
                    "--output-format",
                    "json",
                ]);
                if let Some(ref cid) = conversation_id {
                    if !cid.trim().is_empty() {
                        c.args(["--conversation", cid.trim()]);
                    }
                }
                c.args(["-p", &full_prompt]);
                c
            }
            "codex" => {
                let codex_bin = PathBuf::from("/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
                let codex_bin = if codex_bin.is_file() {
                    codex_bin
                } else {
                    find_local_bin("codex").unwrap_or_else(|| PathBuf::from("codex"))
                };
                let mut c = build_wrapped(&codex_bin);
                c.arg("exec");
                if let Some(ref cid) = conversation_id {
                    if !cid.trim().is_empty() {
                        c.args(["resume", cid.trim()]);
                    } else {
                        c.args(["--add-dir", &vibe_dir.to_string_lossy()]);
                    }
                } else {
                    c.args(["--add-dir", &vibe_dir.to_string_lossy()]);
                }
                if auto_approve {
                    c.arg("--dangerously-bypass-approvals-and-sandbox");
                }
                c.args(["--skip-git-repo-check", &full_prompt]);
                c
            }
            _ => {
                let claude_bin = find_local_bin("claude").unwrap_or_else(|| PathBuf::from("claude"));
                let mut c = build_wrapped(&claude_bin);
                if auto_approve {
                    c.arg("--dangerously-skip-permissions");
                }
                c.args([
                    "--add-dir",
                    &vibe_dir.to_string_lossy(),
                    "--output-format",
                    "json",
                ]);
                if let Some(ref cid) = conversation_id {
                    if !cid.trim().is_empty() {
                        c.args(["--resume", cid.trim()]);
                    }
                }
                c.args(["-p", &full_prompt]);
                c
            }
        };

        cmd.current_dir(&root)
            .env("PATH", path_env)
            .env("WHO_SPOKE_DATA_DIR", data_dir())
            .env("WHO_SPOKE_RECORDINGS_DIR", &vibe_dir);

        let out = cmd.output().map_err(|e| format!("Failed to launch {eng}: {e}"))?;
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
        let combined = format!("{stdout}\n{stderr}");

        if combined.contains("Authentication required") {
            return Err(format!("{eng} requires sign-in first. Please authenticate `{eng}` in Terminal."));
        }
        if !out.status.success() && stdout.trim().is_empty() {
            return Err(format!("{eng} exited with {}: {}", out.status, stderr.trim()));
        }

        if eng == "codex" {
            // Codex prints session id on stderr ("session id: <uuid>") and clean final reply on stdout
            let cid = stderr
                .lines()
                .find_map(|l| l.trim().strip_prefix("session id:").map(|s| s.trim().to_string()))
                .or(conversation_id);
            let reply = if !stdout.trim().is_empty() {
                stdout.trim().to_string()
            } else {
                stderr.trim().to_string()
            };
            return Ok(AgyReply {
                reply,
                conversation_id: cid,
            });
        }

        // Parse the last JSON line from stdout (ignoring any wrapper banner lines)
        let json_line = stdout
            .lines()
            .rev()
            .map(str::trim)
            .find(|l| l.starts_with('{') && l.ends_with('}'));

        if let Some(line) = json_line {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                let reply = v
                    .get("response")
                    .or_else(|| v.get("result"))
                    .or_else(|| v.get("text"))
                    .or_else(|| v.get("message"))
                    .and_then(|x| x.as_str())
                    .map(|s| s.trim().to_string())
                    .unwrap_or_else(|| stdout.trim().to_string());
                let cid = v
                    .get("conversation_id")
                    .or_else(|| v.get("conversationId"))
                    .or_else(|| v.get("session_id"))
                    .and_then(|x| x.as_str())
                    .map(|s| s.to_string())
                    .or(conversation_id);
                return Ok(AgyReply {
                    reply,
                    conversation_id: cid,
                });
            }
        }

        Ok(AgyReply {
            reply: stdout.trim().to_string(),
            conversation_id,
        })
    })
    .await
    .map_err(|e| format!("Assistant task failed: {e}"))?
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct RecordingStatus {
    recording: bool,
    folder_name: String,
    elapsed: f64,
    mic_level: f64,
    sys_level: f64,
    mic_active: bool,
    sys_active: bool,
    engine: String,
    error: Option<String>,
}

struct ActiveRecorder {
    child: Child,
    stdin: Option<ChildStdin>,
    folder_name: String,
    out_dir: PathBuf,
    engine: String,
    status: Arc<Mutex<RecordingStatus>>,
}

struct RecorderState(Mutex<Option<ActiveRecorder>>);

#[tauri::command]
fn start_recording(
    state: tauri::State<'_, RecorderState>,
    engine: Option<String>,
) -> Result<RecordingStatus, String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if guard.is_some() {
        return Err("Recording is already in progress".to_string());
    }

    let eng = match engine.as_deref().unwrap_or("mlx-whisper") {
        "parakeet" => "parakeet".to_string(),
        _ => "mlx-whisper".to_string(),
    };

    let now = chrono::Local::now();
    let folder_name = format!("WhoSpoke-{}", now.format("%Y-%m-%d_%H%M%S"));
    let out_dir = vibe_root().join(&folder_name);
    fs::create_dir_all(&out_dir).map_err(|e| format!("Cannot create recording folder: {e}"))?;

    let recorder_bin = who_spoke_root().join("recorder/who-spoke-recorder");
    if !recorder_bin.is_file() {
        return Err(format!("Recorder binary not found at {}", recorder_bin.display()));
    }

    let mut child = Command::new(&recorder_bin)
        .args(["--out-dir", &out_dir.to_string_lossy()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to start recorder: {e}"))?;

    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or_else(|| "Recorder stdout unavailable".to_string())?;
    let mut stderr = child.stderr.take();

    // Wait for the initial {"event":"started",...} handshake line before reporting recording=true
    let mut reader = BufReader::new(stdout);
    let mut first_line = String::new();
    let bytes_read = reader
        .read_line(&mut first_line)
        .map_err(|e| format!("Failed reading recorder startup event: {e}"))?;

    if bytes_read == 0 {
        let mut err_msg = String::new();
        if let Some(ref mut se) = stderr {
            let _ = std::io::Read::read_to_string(se, &mut err_msg);
        }
        let _ = child.wait();
        let clean = err_msg.trim();
        return Err(if clean.is_empty() {
            "Recorder exited immediately. Check Microphone and System Audio permissions in macOS System Settings.".to_string()
        } else {
            format!("Recorder failed to start: {clean}")
        });
    }

    let parsed_start = serde_json::from_str::<serde_json::Value>(first_line.trim()).unwrap_or(serde_json::Value::Null);
    let mic_active = parsed_start.get("micActive").and_then(|x| x.as_bool()).unwrap_or(false);
    let sys_active = parsed_start.get("sysActive").and_then(|x| x.as_bool()).unwrap_or(false);
    if !mic_active && !sys_active {
        let _ = child.kill();
        let _ = child.wait();
        return Err("Neither microphone nor system audio capture could start. Check macOS Privacy & Security permissions.".to_string());
    }

    let initial = RecordingStatus {
        recording: true,
        folder_name: folder_name.clone(),
        elapsed: 0.0,
        mic_level: 0.0,
        sys_level: 0.0,
        mic_active,
        sys_active,
        engine: eng.clone(),
        error: None,
    };
    let status_arc = Arc::new(Mutex::new(initial.clone()));
    let status_reader = Arc::clone(&status_arc);

    std::thread::spawn(move || {
        for line in reader.lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if let Ok(mut st) = status_reader.lock() {
                    if v.get("event").and_then(|x| x.as_str()) == Some("stopped") {
                        st.recording = false;
                        break;
                    }
                    if let Some(e) = v.get("elapsed").and_then(|x| x.as_f64()) {
                        st.elapsed = e;
                    }
                    if let Some(m) = v.get("micLevel").and_then(|x| x.as_f64()) {
                        st.mic_level = m;
                    }
                    if let Some(s) = v.get("sysLevel").and_then(|x| x.as_f64()) {
                        st.sys_level = s;
                    }
                    if let Some(ma) = v.get("micActive").and_then(|x| x.as_bool()) {
                        st.mic_active = ma;
                    }
                    if let Some(sa) = v.get("sysActive").and_then(|x| x.as_bool()) {
                        st.sys_active = sa;
                    }
                }
            }
        }
        // Recorder stdout closed — mark stopped if it exited unexpectedly
        if let Ok(mut st) = status_reader.lock() {
            if st.recording {
                st.recording = false;
                st.error = Some("Recorder process stopped unexpectedly.".to_string());
            }
        }
    });

    *guard = Some(ActiveRecorder {
        child,
        stdin,
        folder_name,
        out_dir,
        engine: eng,
        status: status_arc,
    });
    Ok(initial)
}

#[tauri::command]
fn get_recording_status(state: tauri::State<'_, RecorderState>) -> RecordingStatus {
    let Ok(mut guard) = state.0.lock() else {
        return RecordingStatus::default();
    };
    let mut exited_err: Option<String> = None;
    if let Some(ref mut rec) = *guard {
        if let Ok(Some(exit_status)) = rec.child.try_wait() {
            exited_err = Some(if exit_status.success() {
                "Recorder stopped.".to_string()
            } else {
                format!("Recorder exited unexpectedly ({exit_status}). Check audio permissions.")
            });
        } else if let Ok(st) = rec.status.lock() {
            return st.clone();
        }
    }
    if let Some(err) = exited_err {
        guard.take();
        return RecordingStatus {
            recording: false,
            error: Some(err),
            ..RecordingStatus::default()
        };
    }
    RecordingStatus::default()
}

#[tauri::command]
fn stop_recording(state: tauri::State<'_, RecorderState>) -> Result<String, String> {
    let active = {
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        guard.take()
    };
    let Some(mut rec) = active else {
        return Err("No active recording".to_string());
    };

    if let Some(mut stdin) = rec.stdin.take() {
        let _ = stdin.write_all(b"stop\n");
        let _ = stdin.flush();
        drop(stdin);
    }
    let _ = rec.child.wait();

    // Launch local MLX transcription + voiceprint ID in background
    let root = who_spoke_root();
    let py = mlx_python_bin();
    let script = root.join("transcribe_recording.py");
    Command::new(&py)
        .args([
            &script.to_string_lossy().to_string(),
            &rec.out_dir.to_string_lossy().to_string(),
            "--engine",
            &rec.engine,
            "--self-name",
            &self_name(),
        ])
        .current_dir(&root)
        .env("WHO_SPOKE_DATA_DIR", data_dir())
        .env("WHO_SPOKE_RECORDINGS_DIR", vibe_root())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to start transcription: {e}"))?;

    Ok(rec.folder_name)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActiveMeetingApp {
    bundle_id: String,
    app_name: String,
}

#[tauri::command]
fn detect_meeting_mic() -> Vec<ActiveMeetingApp> {
    let recorder_bin = who_spoke_root().join("recorder/who-spoke-recorder");
    let Ok(out) = Command::new(&recorder_bin).arg("--detect-mic").output() else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    serde_json::from_slice::<Vec<ActiveMeetingApp>>(&out.stdout).unwrap_or_default()
}

#[tauri::command]
fn send_meeting_notification(title: String, body: String) {
    let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', " ");
    let script = format!(
        "display notification \"{}\" with title \"{}\"",
        esc(&body),
        esc(&title)
    );
    let _ = Command::new("osascript").args(["-e", &script]).output();
}

#[tauri::command]
fn import_audio_file(file_path: String, engine: Option<String>) -> Result<String, String> {
    let src = PathBuf::from(file_path.trim());
    if !src.is_file() {
        return Err(format!("Audio file not found: {}", src.display()));
    }
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let supported = ["wav", "m4a", "mp3", "flac", "ogg", "aac", "mp4", "mov", "webm", "caf", "aiff"];
    if !supported.contains(&ext.as_str()) {
        return Err(format!("Unsupported file format '.{ext}'"));
    }

    let raw_stem = src
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("ImportedAudio");
    let safe_stem: String = raw_stem
        .chars()
        .map(|c| if c == '/' || c == '\\' || c == ':' { '_' } else { c })
        .take(48)
        .collect();
    let now = chrono::Local::now();
    let folder_name = format!("{}_{}", now.format("%Y-%m-%d_%H%M"), safe_stem.trim());
    let out_dir = vibe_root().join(&folder_name);
    fs::create_dir_all(&out_dir).map_err(|e| format!("Cannot create folder: {e}"))?;

    let eng = match engine.as_deref().unwrap_or("mlx-whisper") {
        "parakeet" => "parakeet",
        _ => "mlx-whisper",
    };

    let root = who_spoke_root();
    let py = mlx_python_bin();
    let script = root.join("transcribe_recording.py");
    Command::new(&py)
        .args([
            &script.to_string_lossy().to_string(),
            &out_dir.to_string_lossy().to_string(),
            "--import-file",
            &src.to_string_lossy().to_string(),
            "--title",
            raw_stem,
            "--engine",
            eng,
            "--self-name",
            &self_name(),
        ])
        .current_dir(&root)
        .env("WHO_SPOKE_DATA_DIR", data_dir())
        .env("WHO_SPOKE_RECORDINGS_DIR", vibe_root())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to start audio analysis: {e}"))?;

    Ok(folder_name)
}

#[tauri::command]
async fn pick_and_import_audio(engine: Option<String>) -> Result<Option<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(|| -> Result<Option<String>, String> {
        let out = Command::new("osascript")
            .args([
                "-e",
                "POSIX path of (choose file with prompt \"Choose an audio or video file to import and analyze\" of type {\"public.audio\", \"public.movie\"})",
            ])
            .output()
            .map_err(|e| format!("Failed to open file dialog: {e}"))?;
        if !out.status.success() {
            return Ok(None);
        }
        let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if path.is_empty() {
            Ok(None)
        } else {
            Ok(Some(path))
        }
    })
    .await
    .map_err(|e| format!("File picker task failed: {e}"))??;

    match picked {
        Some(path) => Ok(Some(import_audio_file(path, engine)?)),
        None => Ok(None),
    }
}

fn main() {
    tauri::Builder::default()
        .manage(RecorderState(Mutex::new(None)))
        .manage(RuntimeInstallState(Mutex::new((false, String::new()))))
        .invoke_handler(tauri::generate_handler![
            list_meetings,
            get_meeting_detail,
            save_meeting_notes,
            delete_meeting,
            list_people,
            update_person,
            rename_person,
            delete_person,
            delete_voice_sample,
            dismiss_unknown_speaker,
            assign_speaker,
            identify_meeting,
            retranscribe_meeting,
            search_meetings,
            transcribe_voice,
            ask_assistant,
            get_watch_status,
            get_voice_sample_clip,
            start_recording,
            get_recording_status,
            stop_recording,
            detect_meeting_mic,
            send_meeting_notification,
            import_audio_file,
            pick_and_import_audio,
            get_app_config,
            save_app_config,
            load_assistant_history,
            save_assistant_history,
            check_runtime_status,
            bootstrap_runtime,
        ])
        .run(tauri::generate_context!())
        .expect("error while running WhoSpoke");
}
