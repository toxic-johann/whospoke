import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import {
  Bot,
  Calendar,
  Check,
  CheckSquare,
  Clock,
  FileText,
  Languages,
  Loader2,
  Mic,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search as SearchIcon,
  Settings,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Users,
  Volume2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AssistantPanel } from './AssistantPanel'
import {
  CATEGORY_META,
  fmtDuration,
  fmtTime,
  ROLE_META,
  ROLE_ORDER,
  type FollowUp,
  type MeetingDetail,
  type MeetingNotes,
  type MeetingSummary,
  type PersonProfile,
  type SearchHit,
} from './types'

type NavTab = 'meetings' | 'people' | 'search' | 'assistant'

interface WatchStatus {
  state: 'idle' | 'settling' | 'processing' | string
  currentFolder?: string | null
  progress: number
  message: string
  updatedAt: string
  lastResult?: {
    folder: string
    ok: boolean
    matched: string[]
    unknownCount: number
    completedAt: string
  } | null
}

interface RecordingStatus {
  recording: boolean
  folderName: string
  elapsed: number
  micLevel: number
  sysLevel: number
  micActive: boolean
  sysActive: boolean
  engine: string
  error?: string | null
}

interface ActiveMeetingApp {
  bundleId: string
  appName: string
}

type AutoDetectMode = 'off' | 'notify' | 'auto'

interface AppConfig {
  whoSpokeHome?: string | null
  recordingsDir?: string | null
  dataDir?: string | null
  selfName?: string | null
  assistantWrapper?: string[]
  llmBaseUrl?: string | null
  llmModel?: string | null
  llmApiKey?: string | null
  cliAutoApprove?: boolean
}

interface RuntimeStatus {
  ready: boolean
  hasPython: boolean
  hasModels: boolean
  hasRecorder: boolean
  runtimeDir: string
  installing: boolean
  log: string
}

export default function App() {
  const [tab, setTab] = useState<NavTab>('meetings')
  const [meetings, setMeetings] = useState<MeetingSummary[]>([])
  const [people, setPeople] = useState<PersonProfile[]>([])
  const [loading, setLoading] = useState(false)
  const [watchStatus, setWatchStatus] = useState<WatchStatus | null>(null)
  const lastCompletedRef = useRef<string | null>(null)
  const [recStatus, setRecStatus] = useState<RecordingStatus | null>(null)
  const [asrEngine, setAsrEngine] = useState<'mlx-whisper' | 'parakeet'>('mlx-whisper')
  const [recBusy, setRecBusy] = useState(false)
  const [recError, setRecError] = useState<string | null>(null)
  const [draggingAudio, setDraggingAudio] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [appConfig, setAppConfig] = useState<AppConfig>({})
  const [wrapperDraft, setWrapperDraft] = useState('')
  const [configSaved, setConfigSaved] = useState(false)
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatus | null>(null)
  const [runtimeInstalling, setRuntimeInstalling] = useState(false)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const [autoDetectMode, setAutoDetectMode] = useState<AutoDetectMode>(() => {
    const saved = localStorage.getItem('whospoke_auto_detect_mode')
    return saved === 'off' || saved === 'notify' || saved === 'auto' ? saved : 'notify'
  })
  const [detectedMeetingApp, setDetectedMeetingApp] = useState<string | null>(null)
  const micActiveHitsRef = useRef(0)
  const micIdleHitsRef = useRef(0)
  const autoStartedRef = useRef(false)
  const suppressedSessionRef = useRef(false)
  const notifiedSessionRef = useRef(false)
  const recRecordingRef = useRef(false)
  const recBusyRef = useRef(false)

  // Meetings tab state
  const [catFilter, setCatFilter] = useState<string>('all')
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null)
  const [detail, setDetail] = useState<MeetingDetail | null>(null)
  const [identifying, setIdentifying] = useState(false)
  const [editingSpk, setEditingSpk] = useState<number | null>(null)
  const [spkDraft, setSpkDraft] = useState('')
  const [spkEnroll, setSpkEnroll] = useState(true)
  const [newFollowUp, setNewFollowUp] = useState('')
  const [newFollowUpOwner, setNewFollowUpOwner] = useState('Me')
  const [confirmDeleteMeeting, setConfirmDeleteMeeting] = useState(false)
  const [retranscribeOpen, setRetranscribeOpen] = useState(false)
  const [retranscribeLang, setRetranscribeLang] = useState('en')
  const [retranscribeEngine, setRetranscribeEngine] = useState<'mlx-whisper' | 'parakeet'>('mlx-whisper')
  const audioRef = useRef<HTMLAudioElement | null>(null)

  // People tab state
  const [selectedPerson, setSelectedPerson] = useState<string | null>(null)
  const [personRole, setPersonRole] = useState('direct_report')
  const [personTitle, setPersonTitle] = useState('')
  const [personNotes, setPersonNotes] = useState('')
  const [personSavedToast, setPersonSavedToast] = useState(false)
  const [renamingPerson, setRenamingPerson] = useState(false)
  const [renamePersonDraft, setRenamePersonDraft] = useState('')
  const [confirmDeletePerson, setConfirmDeletePerson] = useState(false)
  const [playingClipKey, setPlayingClipKey] = useState<string | null>(null)
  const [loadingClipKey, setLoadingClipKey] = useState<string | null>(null)
  const [activeClip, setActiveClip] = useState<{ key: string; label: string; url: string } | null>(null)

  // Search tab state
  const [query, setQuery] = useState('')
  const [searchSpeaker, setSearchSpeaker] = useState('all')
  const [searchCategory, setSearchCategory] = useState('all')
  const [hits, setHits] = useState<SearchHit[]>([])

  const refreshAll = useCallback(async () => {
    setLoading(true)
    try {
      const [m, p] = await Promise.all([
        invoke<MeetingSummary[]>('list_meetings'),
        invoke<PersonProfile[]>('list_people'),
      ])
      setMeetings(m)
      setPeople(p)
      if (!selectedFolder && m.length > 0) setSelectedFolder(m[0].folderName)
      if (!selectedPerson && p.length > 0) {
        const firstDr = p.find((x) => x.role === 'direct_report') ?? p[0]
        setSelectedPerson(firstDr.name)
      }
    } finally {
      setLoading(false)
    }
  }, [selectedFolder, selectedPerson])

  useEffect(() => {
    void refreshAll()
    void invoke<RuntimeStatus>('check_runtime_status')
      .then((st) => setRuntimeStatus(st))
      .catch(() => {})
    void invoke<AppConfig>('get_app_config')
      .then((cfg) => {
        setAppConfig(cfg)
        if (cfg.selfName) setNewFollowUpOwner(cfg.selfName)
      })
      .catch(() => {})
  }, [])

  async function handleBootstrapRuntime() {
    setRuntimeInstalling(true)
    setRuntimeError(null)
    try {
      await invoke<string>('bootstrap_runtime')
      const st = await invoke<RuntimeStatus>('check_runtime_status')
      setRuntimeStatus(st)
      await refreshAll()
    } catch (e) {
      setRuntimeError(String(e))
    } finally {
      setRuntimeInstalling(false)
    }
  }

  useEffect(() => {
    if (!settingsOpen) return
    void invoke<AppConfig>('get_app_config')
      .then((cfg) => {
        setAppConfig(cfg)
        setWrapperDraft((cfg.assistantWrapper ?? []).join(' '))
      })
      .catch(() => {})
  }, [settingsOpen])

  async function handleSaveConfig() {
    const tokens = wrapperDraft.trim().split(/\s+/).filter(Boolean)
    const nextCfg = { ...appConfig, assistantWrapper: tokens }
    setAppConfig(nextCfg)
    await invoke('save_app_config', { config: nextCfg })
    if (nextCfg.selfName) setNewFollowUpOwner(nextCfg.selfName)
    setConfigSaved(true)
    setTimeout(() => setConfigSaved(false), 1500)
    await refreshAll()
  }

  // Poll native dual-track recorder status while recording
  useEffect(() => {
    if (!recStatus?.recording) return
    let active = true
    const poll = async () => {
      try {
        const st = await invoke<RecordingStatus>('get_recording_status')
        if (!active) return
        if (!st.recording) {
          setRecStatus(null)
          if (st.error) setRecError(st.error)
        } else {
          setRecStatus(st)
        }
      } catch {
        // ignore
      }
    }
    const id = setInterval(() => void poll(), 300)
    return () => {
      active = false
      clearInterval(id)
    }
  }, [recStatus?.recording])

  useEffect(() => {
    recRecordingRef.current = Boolean(recStatus?.recording)
  }, [recStatus?.recording])

  useEffect(() => {
    recBusyRef.current = recBusy
  }, [recBusy])

  useEffect(() => {
    localStorage.setItem('whospoke_auto_detect_mode', autoDetectMode)
    if (autoDetectMode === 'off') {
      setDetectedMeetingApp(null)
      micActiveHitsRef.current = 0
      micIdleHitsRef.current = 0
    }
  }, [autoDetectMode])

  const handleStartRecording = useCallback(
    async (isAuto = false) => {
      setRecBusy(true)
      setRecError(null)
      setDetectedMeetingApp(null)
      try {
        const st = await invoke<RecordingStatus>('start_recording', { engine: asrEngine })
        autoStartedRef.current = isAuto
        setRecStatus(st)
      } catch (e) {
        setRecError(String(e))
      } finally {
        setRecBusy(false)
      }
    },
    [asrEngine],
  )

  const handleStopRecording = useCallback(async (isAuto = false) => {
    setRecBusy(true)
    setRecError(null)
    try {
      await invoke<string>('stop_recording')
      setRecStatus(null)
      autoStartedRef.current = false
      if (!isAuto) {
        // User manually stopped — do not auto-restart until the meeting app releases the mic
        suppressedSessionRef.current = true
      }
    } catch (e) {
      setRecError(String(e))
    } finally {
      setRecBusy(false)
    }
  }, [])

  // Support native drag-and-drop of audio/video files anywhere onto the WhoSpoke window
  useEffect(() => {
    let unlisten: (() => void) | null = null
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === 'enter' || event.payload.type === 'over') {
          setDraggingAudio(true)
        } else if (event.payload.type === 'leave') {
          setDraggingAudio(false)
        } else if (event.payload.type === 'drop') {
          setDraggingAudio(false)
          const paths = event.payload.paths ?? []
          const supported = /\.(wav|m4a|mp3|flac|ogg|aac|mp4|mov|webm|caf|aiff)$/i
          const match = paths.find((p) => supported.test(p))
          if (match) {
            setRecError(null)
            void invoke<string>('import_audio_file', { filePath: match, engine: asrEngine }).catch((e) =>
              setRecError(String(e)),
            )
          } else if (paths.length > 0) {
            setRecError('Drop an audio or video file (.m4a / .mp3 / .wav / .mp4)')
          }
        }
      })
      .then((fn) => {
        unlisten = fn
      })
    return () => {
      if (unlisten) unlisten()
    }
  }, [asrEngine])

  async function handlePickAudio() {
    setRecError(null)
    try {
      await invoke<string | null>('pick_and_import_audio', { engine: asrEngine })
    } catch (e) {
      setRecError(String(e))
    }
  }

  // Poll macOS CoreAudio process list every 2s to detect common meeting apps using the mic
  useEffect(() => {
    if (autoDetectMode === 'off') return
    let alive = true
    const check = async () => {
      try {
        const apps = await invoke<ActiveMeetingApp[]>('detect_meeting_mic')
        if (!alive) return
        if (apps.length > 0) {
          micActiveHitsRef.current += 1
          micIdleHitsRef.current = 0
          const appName = apps[0].appName

          if (!recRecordingRef.current && !recBusyRef.current && !suppressedSessionRef.current) {
            if (autoDetectMode === 'auto' && micActiveHitsRef.current >= 3) {
              void handleStartRecording(true)
              void invoke('send_meeting_notification', {
                title: 'WhoSpoke Auto-Recording Started',
                body: `Detected ${appName} using microphone. Dual-track recording is now active.`,
              })
            } else if (autoDetectMode === 'notify' && micActiveHitsRef.current >= 2) {
              setDetectedMeetingApp(appName)
              if (!notifiedSessionRef.current) {
                notifiedSessionRef.current = true
                void invoke('send_meeting_notification', {
                  title: `${appName} meeting detected`,
                  body: 'Open WhoSpoke and click Record Meeting to start dual-track capture.',
                })
              }
            }
          }
        } else {
          micActiveHitsRef.current = 0
          micIdleHitsRef.current += 1
          suppressedSessionRef.current = false
          notifiedSessionRef.current = false
          setDetectedMeetingApp(null)

          // Auto-stop after 10s (5 polls) of meeting app releasing the mic
          if (autoStartedRef.current && recRecordingRef.current && !recBusyRef.current && micIdleHitsRef.current >= 5) {
            void handleStopRecording(true)
          }
        }
      } catch {
        // ignore detection errors
      }
    }
    const id = setInterval(() => void check(), 2000)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [autoDetectMode, handleStartRecording, handleStopRecording])

  // Poll watcher status every 2s for live progress bar & auto-refresh when a new recording finishes
  useEffect(() => {
    let active = true
    const poll = async () => {
      try {
        const s = await invoke<WatchStatus>('get_watch_status')
        if (!active) return
        setWatchStatus(s)
        const completedAt = s.lastResult?.completedAt ?? ''
        if (lastCompletedRef.current !== null && completedAt && completedAt !== lastCompletedRef.current) {
          await refreshAll()
          if (s.lastResult?.folder) {
            setCatFilter('all')
            setSelectedFolder(s.lastResult.folder)
            await loadDetail(s.lastResult.folder)
            setTab('meetings')
          }
        }
        lastCompletedRef.current = completedAt
      } catch {
        // ignore polling error
      }
    }
    void poll()
    const timer = setInterval(() => void poll(), 1000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [refreshAll])

  const loadDetail = useCallback(async (folderName: string) => {
    try {
      const d = await invoke<MeetingDetail>('get_meeting_detail', { folderName })
      setDetail(d)
      setEditingSpk(null)
    } catch (e) {
      console.error(e)
    }
  }, [])

  useEffect(() => {
    setConfirmDeleteMeeting(false)
    setRetranscribeOpen(false)
    if (selectedFolder) void loadDetail(selectedFolder)
  }, [selectedFolder, loadDetail])

  async function handleRetranscribe() {
    if (!detail) return
    const target = detail.summaryInfo.folderName
    setRetranscribeOpen(false)
    await invoke('retranscribe_meeting', {
      folderName: target,
      language: retranscribeLang,
      engine: retranscribeEngine,
    })
  }

  async function handleDeleteMeeting() {
    if (!detail) return
    const target = detail.summaryInfo.folderName
    setConfirmDeleteMeeting(false)
    await invoke('delete_meeting', { folderName: target })
    setDetail(null)
    const remaining = meetings.filter((m) => m.folderName !== target)
    setSelectedFolder(remaining[0]?.folderName ?? null)
    await refreshAll()
  }

  const activePerson = useMemo(
    () => people.find((p) => p.name === selectedPerson) ?? null,
    [people, selectedPerson],
  )

  useEffect(() => {
    if (activePerson) {
      setPersonRole(ROLE_ORDER.includes(activePerson.role) ? activePerson.role : 'stakeholder')
      setPersonTitle(activePerson.title)
      setPersonNotes(activePerson.notes)
      setRenamingPerson(false)
      setConfirmDeletePerson(false)
    }
  }, [activePerson])

  const filteredMeetings = useMemo(() => {
    if (catFilter === 'all') return meetings
    if (catFilter === 'needs_id') return meetings.filter((m) => m.unknownCount > 0)
    return meetings.filter((m) => m.category === catFilter)
  }, [meetings, catFilter])

  const peopleByRole = useMemo(() => {
    const map: Record<string, PersonProfile[]> = {}
    for (const r of ROLE_ORDER) map[r] = []
    for (const p of people) {
      const key = ROLE_ORDER.includes(p.role) ? p.role : 'stakeholder'
      map[key].push(p)
    }
    return map
  }, [people])

  const knownNames = useMemo(() => people.map((p) => p.name), [people])

  const unknownSpeakersList = useMemo(() => {
    const out: { folderName: string; title: string; date: string; speakerId: number; label: string; durationSec: number }[] = []
    for (const m of meetings) {
      for (const p of m.participants) {
        if (p.isUnknown && !p.isIgnored && p.durationSec >= 5) {
          out.push({
            folderName: m.folderName,
            title: m.title,
            date: m.date,
            speakerId: p.speakerId,
            label: p.name,
            durationSec: p.durationSec,
          })
        }
      }
    }
    return out
  }, [meetings])

  const stopClip = useCallback(() => {
    setActiveClip(null)
    setPlayingClipKey(null)
  }, [])

  async function playVoiceClip(key: string, source: string, speakerIds: number[], label?: string) {
    if (playingClipKey === key) {
      stopClip()
      return
    }
    setLoadingClipKey(key)
    try {
      const dataUrl = await invoke<string>('get_voice_sample_clip', { source, speakerIds })
      setActiveClip({ key, label: label ?? source, url: dataUrl })
      setPlayingClipKey(key)
    } catch (e) {
      console.error('Failed to play voice clip:', e)
    } finally {
      setLoadingClipKey(null)
    }
  }

  async function handleRenamePerson() {
    if (!activePerson) return
    const next = renamePersonDraft.trim()
    setRenamingPerson(false)
    if (!next || next === activePerson.name) return
    await invoke('rename_person', { oldName: activePerson.name, newName: next })
    setSelectedPerson(next)
    await refreshAll()
    if (selectedFolder) await loadDetail(selectedFolder)
  }

  async function handleDismissUnknown(folderName: string, speakerId: number) {
    const key = `unk::${folderName}::${speakerId}`
    if (playingClipKey === key) stopClip()
    await invoke('dismiss_unknown_speaker', { folderName, speakerId })
    await refreshAll()
    if (selectedFolder === folderName) await loadDetail(folderName)
  }

  async function handleDeletePerson() {
    if (!activePerson) return
    const target = activePerson.name
    setConfirmDeletePerson(false)
    if (playingClipKey?.includes(target)) stopClip()
    await invoke('delete_person', { name: target })
    setSelectedPerson(null)
    await refreshAll()
    if (selectedFolder) await loadDetail(selectedFolder)
  }

  async function handleDeleteVoiceSample(name: string, source: string) {
    const key = `vp::${name}::${source}`
    if (playingClipKey === key) stopClip()
    await invoke('delete_voice_sample', { name, source })
    await refreshAll()
  }

  function seekAndPlay(sec: number) {
    if (!audioRef.current) return
    audioRef.current.currentTime = Math.max(0, sec)
    void audioRef.current.play()
  }

  async function saveNotes(nextNotes: MeetingNotes) {
    if (!detail) return
    setDetail({ ...detail, notes: nextNotes })
    await invoke('save_meeting_notes', { folderName: detail.summaryInfo.folderName, notes: nextNotes })
    const m = await invoke<MeetingSummary[]>('list_meetings')
    setMeetings(m)
  }

  async function handleAddFollowUp() {
    if (!detail || !newFollowUp.trim()) return
    const item: FollowUp = {
      id: `${Date.now()}`,
      text: newFollowUp.trim(),
      owner: newFollowUpOwner.trim() || 'Me',
      done: false,
    }
    setNewFollowUp('')
    await saveNotes({ ...detail.notes, followUps: [...detail.notes.followUps, item] })
  }

  async function handleToggleFollowUp(id: string) {
    if (!detail) return
    const next = detail.notes.followUps.map((f) => (f.id === id ? { ...f, done: !f.done } : f))
    await saveNotes({ ...detail.notes, followUps: next })
  }

  async function handleDeleteFollowUp(id: string) {
    if (!detail) return
    const next = detail.notes.followUps.filter((f) => f.id !== id)
    await saveNotes({ ...detail.notes, followUps: next })
  }

  async function handleIdentify() {
    if (!detail) return
    setIdentifying(true)
    try {
      await invoke('identify_meeting', { folderName: detail.summaryInfo.folderName })
      await loadDetail(detail.summaryInfo.folderName)
      await refreshAll()
    } finally {
      setIdentifying(false)
    }
  }

  async function handleAssignSpeaker(speakerId: number) {
    if (!detail) return
    const name = spkDraft.trim()
    setEditingSpk(null)
    await invoke('assign_speaker', {
      folderName: detail.summaryInfo.folderName,
      speakerId,
      name,
      enroll: spkEnroll && Boolean(name),
    })
    await loadDetail(detail.summaryInfo.folderName)
    await refreshAll()
  }

  async function savePersonFields(nextRole: string, nextTitle: string, nextNotes: string) {
    if (!activePerson) return
    const targetName = activePerson.name
    setPeople((prev) =>
      prev.map((p) => (p.name === targetName ? { ...p, role: nextRole, title: nextTitle, notes: nextNotes } : p)),
    )
    await invoke('update_person', {
      name: targetName,
      role: nextRole,
      title: nextTitle,
      notes: nextNotes,
    })
    setPersonSavedToast(true)
    setTimeout(() => setPersonSavedToast(false), 1800)
    await refreshAll()
    if (selectedFolder) await loadDetail(selectedFolder)
  }

  async function handleSavePerson() {
    await savePersonFields(personRole, personTitle, personNotes)
  }

  async function handleSearch() {
    if (!query.trim()) {
      setHits([])
      return
    }
    const res = await invoke<SearchHit[]>('search_meetings', {
      query: query.trim(),
      speakerFilter: searchSpeaker === 'all' ? null : searchSpeaker,
      categoryFilter: searchCategory === 'all' ? null : searchCategory,
    })
    setHits(res)
  }

  function jumpToMeeting(folderName: string, seekSec?: number) {
    setTab('meetings')
    setSelectedFolder(folderName)
    if (seekSec != null) {
      setTimeout(() => seekAndPlay(seekSec), 350)
    }
  }

  const audioSrc = detail?.summaryInfo.audioPath ? convertFileSrc(detail.summaryInfo.audioPath) : undefined

  return (
    <div className="fixed inset-0 flex overflow-hidden overscroll-none bg-zinc-50 text-zinc-900">
      {/* Left App Rail */}
      <aside className="flex w-52 shrink-0 flex-col overflow-y-auto border-r border-zinc-200 bg-zinc-100/80 p-3">
        <div className="mb-4 flex items-center gap-2 px-2 py-1">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-800 text-blue-400">
            <Mic className="h-4 w-4" />
          </div>
          <div>
            <div className="text-sm font-semibold leading-tight">WhoSpoke</div>
            <div className="text-[11px] text-zinc-500">Meetings &amp; People</div>
          </div>
        </div>

        <nav className="space-y-1">
          <button
            type="button"
            onClick={() => setTab('meetings')}
            className={`flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition ${
              tab === 'meetings' ? 'bg-white text-zinc-900 shadow-xs ring-1 ring-zinc-200/80' : 'text-zinc-600 hover:bg-zinc-200/60'
            }`}>
            <Calendar className="h-4 w-4" />
            <span>Meetings</span>
            <span className="ml-auto text-xs text-zinc-400">{meetings.length}</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('people')}
            className={`flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition ${
              tab === 'people' ? 'bg-white text-zinc-900 shadow-xs ring-1 ring-zinc-200/80' : 'text-zinc-600 hover:bg-zinc-200/60'
            }`}>
            <Users className="h-4 w-4" />
            <span>People Hub</span>
            <span className="ml-auto text-xs text-zinc-400">{people.length}</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('search')}
            className={`flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition ${
              tab === 'search' ? 'bg-white text-zinc-900 shadow-xs ring-1 ring-zinc-200/80' : 'text-zinc-600 hover:bg-zinc-200/60'
            }`}>
            <SearchIcon className="h-4 w-4" />
            <span>Memory Search</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('assistant')}
            className={`flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition ${
              tab === 'assistant' ? 'bg-white text-zinc-900 shadow-xs ring-1 ring-zinc-200/80' : 'text-zinc-600 hover:bg-zinc-200/60'
            }`}>
            <Bot className="h-4 w-4 text-blue-600" />
            <span>Assistant</span>
          </button>
        </nav>

        <div className="mt-auto space-y-2 border-t border-zinc-200 pt-3">
          {/* First-run standalone runtime setup card (shown only when .venv or ONNX models are missing) */}
          {runtimeStatus && !runtimeStatus.ready && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-[11px] text-amber-900">
              <div className="font-semibold">One-time Local AI Setup</div>
              <p className="mt-0.5 text-[10px] leading-snug text-amber-800">
                Installs local Python MLX + ~265 MB open-source ONNX models into Application Support.
              </p>
              <button
                type="button"
                disabled={runtimeInstalling}
                onClick={() => void handleBootstrapRuntime()}
                className="mt-2 flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-amber-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-60">
                {runtimeInstalling ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Installing…</span>
                  </>
                ) : (
                  <span>Install Local Runtime</span>
                )}
              </button>
              {runtimeError && (
                <div className="mt-1.5 max-h-16 overflow-y-auto text-[10px] leading-tight text-rose-700">{runtimeError}</div>
              )}
            </div>
          )}

          {/* Native Dual-Track Recorder */}
          <div className="rounded-xl border border-zinc-200/90 bg-white p-2.5 shadow-2xs">
            {recStatus?.recording ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 font-semibold text-rose-600">
                    <span className="h-2 w-2 animate-pulse rounded-full bg-rose-500" />
                    <span>Recording</span>
                  </span>
                  <span className="font-mono text-[11px] font-medium text-zinc-700">{fmtTime(recStatus.elapsed)}</span>
                </div>
                <div className="space-y-1 text-[10px] text-zinc-500">
                  <div className="flex items-center gap-1.5">
                    <span className="w-7 shrink-0">Mic</span>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-100">
                      <div
                        className="h-full rounded-full bg-emerald-500 transition-all duration-150"
                        style={{ width: `${Math.min(100, Math.round(recStatus.micLevel * 100))}%` }}
                      />
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="w-7 shrink-0">Sys</span>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-100">
                      <div
                        className="h-full rounded-full bg-blue-500 transition-all duration-150"
                        style={{ width: `${Math.min(100, Math.round(recStatus.sysLevel * 100))}%` }}
                      />
                    </div>
                  </div>
                </div>
                {(!recStatus.micActive || !recStatus.sysActive) && (
                  <div className="rounded-md bg-amber-50 px-2 py-1 text-[10px] leading-tight text-amber-800">
                    {!recStatus.micActive && 'Mic capture unavailable. '}
                    {!recStatus.sysActive && 'System audio unavailable (check macOS Audio Capture permission).'}
                  </div>
                )}
                <button
                  type="button"
                  disabled={recBusy}
                  onClick={() => void handleStopRecording(false)}
                  className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-rose-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50">
                  <Square className="h-3 w-3 fill-current" />
                  <span>Stop &amp; Transcribe</span>
                </button>
              </div>
            ) : (
              <div className="space-y-1.5">
                {detectedMeetingApp && (
                  <div className="rounded-lg border border-blue-200 bg-blue-50 px-2 py-1.5 text-[10px] text-blue-800">
                    <div className="font-medium">{detectedMeetingApp} call detected</div>
                    <div className="mt-1 flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void handleStartRecording(false)}
                        className="cursor-pointer rounded bg-blue-600 px-2 py-0.5 font-medium text-white hover:bg-blue-700">
                        Record Now
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          suppressedSessionRef.current = true
                          setDetectedMeetingApp(null)
                        }}
                        className="cursor-pointer px-1 text-blue-600 hover:underline">
                        Dismiss
                      </button>
                    </div>
                  </div>
                )}
                <button
                  type="button"
                  disabled={recBusy}
                  onClick={() => void handleStartRecording(false)}
                  className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-700 disabled:opacity-50">
                  <span className="h-2 w-2 rounded-full bg-rose-500" />
                  <span>Record Meeting</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handlePickAudio()}
                  title="Import a local audio/video file (or drag and drop onto the window)"
                  className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50">
                  <Upload className="h-3.5 w-3.5 text-blue-600" />
                  <span>Import Audio</span>
                </button>
                <select
                  value={asrEngine}
                  onChange={(e) => setAsrEngine(e.target.value as 'mlx-whisper' | 'parakeet')}
                  title="Local MLX ASR Engine"
                  className="w-full rounded-md border border-zinc-200 bg-zinc-50 px-1.5 py-1 text-[10px] text-zinc-600">
                  <option value="mlx-whisper">MLX Whisper · Multilingual</option>
                  <option value="parakeet">Parakeet 0.6B · Fast English</option>
                </select>
                <select
                  value={autoDetectMode}
                  onChange={(e) => setAutoDetectMode(e.target.value as AutoDetectMode)}
                  title="Auto-detect meeting apps using microphone"
                  className="w-full rounded-md border border-zinc-200 bg-zinc-50 px-1.5 py-1 text-[10px] text-zinc-600">
                  <option value="auto">Meeting Detect · Auto-Record</option>
                  <option value="notify">Meeting Detect · Notify</option>
                  <option value="off">Meeting Detect · Off</option>
                </select>
                {recError && <div className="text-[10px] leading-tight text-rose-600">{recError}</div>}
              </div>
            )}
          </div>

          {watchStatus && (
            <div className="rounded-lg border border-zinc-200/80 bg-white px-2.5 py-2 text-[11px]">
              <div className="flex items-center gap-1.5 font-medium text-zinc-700">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    watchStatus.state === 'processing' || watchStatus.state === 'settling'
                      ? 'animate-pulse bg-blue-500'
                      : 'bg-emerald-500'
                  }`}
                />
                <span className="truncate">
                  {watchStatus.state === 'processing'
                    ? 'Identifying…'
                    : watchStatus.state === 'settling'
                      ? 'New recording…'
                      : 'Auto-watch active'}
                </span>
              </div>
              {(watchStatus.state === 'processing' || watchStatus.state === 'settling') && (
                <>
                  {watchStatus.currentFolder && (
                    <div className="mt-1 truncate text-[10px] text-zinc-500">{watchStatus.currentFolder}</div>
                  )}
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-zinc-100">
                    <div
                      className="h-full rounded-full bg-blue-600 transition-all duration-300"
                      style={{ width: `${Math.max(15, watchStatus.progress)}%` }}
                    />
                  </div>
                </>
              )}
              {watchStatus.state === 'idle' && watchStatus.lastResult && (
                <div className="mt-1 truncate text-[10px] text-zinc-400" title={watchStatus.lastResult.folder}>
                  Last: {watchStatus.lastResult.matched.join(', ') || watchStatus.lastResult.folder}
                </div>
              )}
            </div>
          )}
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={() => void refreshAll()}
              disabled={loading}
              title="Rescan local recordings and data folders"
              className="flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50">
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Rescan Folder</span>
            </button>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              title="Settings (Self Name, Directories, Ollama / OpenAI API)"
              className="inline-flex cursor-pointer items-center justify-center rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900">
              <Settings className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      {tab === 'meetings' && (
        <div className="flex min-w-0 flex-1 overflow-hidden">
          {/* Middle Meeting List */}
          <div className="flex w-80 shrink-0 flex-col border-r border-zinc-200 bg-white">
            <div className="border-b border-zinc-100 p-3">
              <div className="flex flex-wrap gap-1.5">
                {[
                  ['all', 'All'],
                  ['team_1on1', '1-on-1'],
                  ['product_sync', 'Product'],
                  ['peer_sync', 'Peer'],
                  ['cross_team', 'Cross-team'],
                  ['personal', 'Personal'],
                  ['needs_id', 'Needs ID'],
                ].map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setCatFilter(key)}
                    className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                      catFilter === key ? 'bg-zinc-900 text-white' : 'bg-zinc-100 text-zinc-600 hover:bg-zinc-200'
                    }`}>
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex-1 space-y-1 overflow-y-auto p-2">
              {filteredMeetings.map((m) => {
                const meta = CATEGORY_META[m.category] ?? CATEGORY_META.other
                const active = m.folderName === selectedFolder
                return (
                  <button
                    key={m.folderName}
                    type="button"
                    onClick={() => setSelectedFolder(m.folderName)}
                    className={`w-full cursor-pointer rounded-xl border p-3 text-left transition ${
                      active ? 'border-blue-300 bg-blue-50/40' : 'border-transparent hover:bg-zinc-50'
                    }`}>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${meta.color}`}>
                        {meta.label}
                      </span>
                      <span className="text-[11px] text-zinc-400">
                        {m.date} · {fmtDuration(m.durationSec)}
                      </span>
                    </div>
                    <div className="truncate text-sm font-semibold text-zinc-900">{m.title}</div>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {m.participants.slice(0, 4).map((p) => (
                        <span
                          key={p.speakerId}
                          className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                            p.isUnknown ? 'bg-amber-50 text-amber-700' : 'bg-zinc-100 text-zinc-700'
                          }`}>
                          <span className={`h-1.5 w-1.5 rounded-full ${(ROLE_META[p.role] ?? ROLE_META.unknown).dot}`} />
                          {p.name}
                        </span>
                      ))}
                    </div>
                    {m.openFollowUps > 0 && (
                      <div className="mt-1.5 text-[11px] font-medium text-blue-600">
                        {m.openFollowUps} open follow-up{m.openFollowUps > 1 ? 's' : ''}
                      </div>
                    )}
                  </button>
                )
              })}
              {filteredMeetings.length === 0 && (
                <div className="p-6 text-center text-xs text-zinc-400">No meetings in this category.</div>
              )}
            </div>
          </div>

          {/* Right Meeting Detail */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-zinc-50/40">
            {detail ? (
              <>
                <div className="border-b border-zinc-200 bg-white px-6 py-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h1 className="text-lg font-semibold text-zinc-900">{detail.summaryInfo.title}</h1>
                      <div className="mt-1 flex items-center gap-3 text-xs text-zinc-500">
                        <span>{detail.summaryInfo.date}</span>
                        <span>·</span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3.5 w-3.5" />
                          {fmtDuration(detail.summaryInfo.durationSec)}
                        </span>
                        <select
                          value={detail.summaryInfo.categoryOverride ?? detail.summaryInfo.category}
                          onChange={(e) => void saveNotes({ ...detail.notes, categoryOverride: e.target.value })}
                          className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-xs font-medium text-zinc-700">
                          {Object.entries(CATEGORY_META).map(([k, v]) => (
                            <option key={k} value={k}>
                              {v.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div className="relative flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setRetranscribeOpen((v) => !v)}
                        title="Re-transcribe this meeting with a specific language or model"
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 shadow-2xs hover:bg-zinc-50">
                        <Languages className="h-3.5 w-3.5 text-zinc-500" />
                        <span>Re-transcribe</span>
                      </button>
                      {retranscribeOpen && (
                        <div className="absolute top-full right-0 z-40 mt-1.5 w-64 rounded-xl border border-zinc-200 bg-white p-3 shadow-lg">
                          <div className="mb-2 text-xs font-semibold text-zinc-800">Re-transcribe with language</div>
                          <div className="space-y-2 text-xs">
                            <div>
                              <label className="mb-1 block text-[11px] text-zinc-500">Language</label>
                              <select
                                value={retranscribeLang}
                                onChange={(e) => setRetranscribeLang(e.target.value)}
                                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1.5 text-xs">
                                <option value="en">English (en)</option>
                                <option value="zh">中文 (zh)</option>
                                <option value="auto">Auto-detect</option>
                                <option value="ja">日本語 (ja)</option>
                                <option value="ko">한국어 (ko)</option>
                                <option value="es">Español (es)</option>
                                <option value="fr">Français (fr)</option>
                                <option value="de">Deutsch (de)</option>
                              </select>
                            </div>
                            <div>
                              <label className="mb-1 block text-[11px] text-zinc-500">ASR Engine</label>
                              <select
                                value={retranscribeEngine}
                                onChange={(e) => setRetranscribeEngine(e.target.value as 'mlx-whisper' | 'parakeet')}
                                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1.5 text-xs">
                                <option value="mlx-whisper">MLX Whisper (Multilingual)</option>
                                <option value="parakeet">Parakeet 0.6B (English fast)</option>
                              </select>
                            </div>
                            <div className="flex justify-end gap-1.5 pt-1">
                              <button
                                type="button"
                                onClick={() => setRetranscribeOpen(false)}
                                className="cursor-pointer rounded-md px-2 py-1 text-[11px] text-zinc-500 hover:bg-zinc-100">
                                Cancel
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleRetranscribe()}
                                className="cursor-pointer rounded-md bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-700">
                                Run Now
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleIdentify()}
                        disabled={identifying}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 shadow-2xs hover:bg-zinc-50 disabled:opacity-50">
                        <Sparkles className="h-3.5 w-3.5 text-blue-600" />
                        <span>{identifying ? 'Identifying…' : 'Identify speakers'}</span>
                      </button>
                      {confirmDeleteMeeting ? (
                        <div className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 py-1">
                          <button
                            type="button"
                            onClick={() => void handleDeleteMeeting()}
                            className="cursor-pointer rounded bg-rose-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-rose-700">
                            Confirm Delete
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteMeeting(false)}
                            className="cursor-pointer px-1 text-[11px] text-zinc-500 hover:text-zinc-800">
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteMeeting(true)}
                          title="Delete this recording and transcript"
                          className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-500 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600">
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>Delete</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Interactive Participants Bar */}
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {detail.summaryInfo.participants.map((p) => (
                      <div key={p.speakerId} className="relative">
                        {editingSpk === p.speakerId ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault()
                              void handleAssignSpeaker(p.speakerId)
                            }}
                            className="flex items-center gap-1.5 rounded-lg border border-blue-300 bg-blue-50/60 px-2 py-1">
                            <input
                              autoFocus
                              list="known-people-list"
                              value={spkDraft}
                              onChange={(e) => setSpkDraft(e.target.value)}
                              placeholder="Person name"
                              className="w-36 rounded border border-zinc-200 bg-white px-1.5 py-0.5 text-xs"
                            />
                            <datalist id="known-people-list">
                              {knownNames.map((n) => (
                                <option key={n} value={n} />
                              ))}
                            </datalist>
                            <label className="flex items-center gap-1 text-[11px] text-zinc-600">
                              <input
                                type="checkbox"
                                checked={spkEnroll}
                                onChange={(e) => setSpkEnroll(e.target.checked)}
                              />
                              Enroll
                            </label>
                            <button type="submit" className="rounded bg-blue-600 px-2 py-0.5 text-[11px] text-white">
                              Save
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingSpk(null)}
                              className="text-[11px] text-zinc-500">
                              Cancel
                            </button>
                          </form>
                        ) : (
                          <div className="inline-flex items-center overflow-hidden rounded-full border border-zinc-200 bg-zinc-50">
                            <button
                              type="button"
                              onClick={() =>
                                void playVoiceClip(
                                  `m::${detail.summaryInfo.folderName}::${p.speakerId}`,
                                  detail.summaryInfo.folderName,
                                  [p.speakerId],
                                )
                              }
                              title={`Listen to ${p.name}`}
                              className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center border-r transition ${
                                p.isUnknown
                                  ? 'border-amber-200 bg-amber-100/80 text-amber-800 hover:bg-amber-200'
                                  : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-100 hover:text-blue-600'
                              }`}>
                              {loadingClipKey === `m::${detail.summaryInfo.folderName}::${p.speakerId}` ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : playingClipKey === `m::${detail.summaryInfo.folderName}::${p.speakerId}` ? (
                                <Square className="h-2.5 w-2.5 fill-current text-blue-600" />
                              ) : (
                                <Play className="h-2.5 w-2.5 fill-current" />
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingSpk(p.speakerId)
                                setSpkDraft(p.isUnknown ? '' : p.name)
                                setSpkEnroll(true)
                              }}
                              title="Click to rename or enroll voiceprint"
                              className={`inline-flex cursor-pointer items-center gap-1.5 px-2.5 py-1 text-xs font-medium transition ${
                                p.isUnknown
                                  ? 'bg-amber-50 text-amber-800 hover:bg-amber-100'
                                  : 'bg-zinc-50 text-zinc-800 hover:bg-zinc-100'
                              }`}>
                              <span className={`h-2 w-2 rounded-full ${(ROLE_META[p.role] ?? ROLE_META.unknown).dot}`} />
                              <span>{p.name}</span>
                              <span className="text-[10px] text-zinc-400">{fmtDuration(p.durationSec)}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>

                  {/* Audio Player */}
                  {audioSrc && (
                    <div className="mt-3">
                      <audio ref={audioRef} src={audioSrc} controls className="h-9 w-full" />
                    </div>
                  )}
                </div>

                {/* Scrollable Body: Notes + Follow-ups + Transcript */}
                <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
                  {/* Manager Notes & Follow-ups */}
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <div className="rounded-xl border border-zinc-200 bg-white p-4">
                      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-500">
                        <FileText className="h-3.5 w-3.5" />
                        <span>Summary &amp; Key Decisions</span>
                      </div>
                      <textarea
                        value={detail.notes.summary}
                        onChange={(e) => setDetail({ ...detail, notes: { ...detail.notes, summary: e.target.value } })}
                        onBlur={() => void saveNotes(detail.notes)}
                        rows={4}
                        placeholder="Add meeting summary, key decisions, or perf notes (auto-saves on blur)…"
                        className="w-full resize-none rounded-lg border border-zinc-200 bg-zinc-50/50 p-2.5 text-xs leading-relaxed text-zinc-800 focus:border-blue-400 focus:bg-white focus:outline-none"
                      />
                    </div>

                    <div className="rounded-xl border border-zinc-200 bg-white p-4">
                      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-500">
                        <CheckSquare className="h-3.5 w-3.5" />
                        <span>Action Items / Follow-ups</span>
                      </div>
                      <div className="space-y-1.5">
                        {detail.notes.followUps.map((f) => (
                          <div key={f.id} className="flex items-center gap-2 rounded-lg px-1.5 py-1 text-xs hover:bg-zinc-50">
                            <button
                              type="button"
                              onClick={() => void handleToggleFollowUp(f.id)}
                              className="cursor-pointer text-zinc-500 hover:text-blue-600">
                              {f.done ? <Check className="h-4 w-4 text-emerald-600" /> : <Square className="h-4 w-4" />}
                            </button>
                            <span className={`flex-1 ${f.done ? 'text-zinc-400 line-through' : 'text-zinc-800'}`}>{f.text}</span>
                            <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-600">{f.owner}</span>
                            <button
                              type="button"
                              onClick={() => void handleDeleteFollowUp(f.id)}
                              className="cursor-pointer text-zinc-300 hover:text-rose-500">
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                      <form
                        onSubmit={(e) => {
                          e.preventDefault()
                          void handleAddFollowUp()
                        }}
                        className="mt-2.5 flex gap-1.5">
                        <input
                          value={newFollowUp}
                          onChange={(e) => setNewFollowUp(e.target.value)}
                          placeholder="Add follow-up…"
                          className="min-w-0 flex-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs focus:border-blue-400 focus:outline-none"
                        />
                        <input
                          value={newFollowUpOwner}
                          onChange={(e) => setNewFollowUpOwner(e.target.value)}
                          placeholder="Owner"
                          className="w-24 rounded-lg border border-zinc-200 px-2 py-1.5 text-xs focus:border-blue-400 focus:outline-none"
                        />
                        <button
                          type="submit"
                          className="inline-flex cursor-pointer items-center rounded-lg bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-700">
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </form>
                    </div>
                  </div>

                  {/* Named Transcript */}
                  <div className="rounded-xl border border-zinc-200 bg-white p-5">
                    <div className="mb-3 text-xs font-semibold uppercase tracking-wider text-zinc-500">
                      Transcript ({detail.turns.length} turns · click timestamp to play)
                    </div>
                    <div className="space-y-3">
                      {detail.turns.map((t, idx) => (
                        <div key={idx} className="group flex gap-3 rounded-lg p-1.5 hover:bg-zinc-50">
                          <button
                            type="button"
                            onClick={() => seekAndPlay(t.start)}
                            className="mt-0.5 inline-flex h-5 w-14 shrink-0 cursor-pointer items-center justify-end gap-1 font-mono text-[11px] text-zinc-400 hover:text-blue-600">
                            <Play className="h-2.5 w-2.5 opacity-0 group-hover:opacity-100" />
                            <span>{fmtTime(t.start)}</span>
                          </button>
                          <div className="min-w-0 flex-1">
                            <div className="mb-0.5 flex items-center gap-1.5">
                              <span className={`h-1.5 w-1.5 rounded-full ${(ROLE_META[t.role] ?? ROLE_META.unknown).dot}`} />
                              <span className="text-xs font-semibold text-zinc-800">{t.name}</span>
                            </div>
                            <p className="text-[13px] leading-relaxed text-zinc-700">{t.text}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center text-sm text-zinc-400">
                Select a meeting to inspect
              </div>
            )}
          </div>
        </div>
      )}

      {/* People Hub Tab */}
      {tab === 'people' && (
        <div className="flex min-w-0 flex-1 overflow-hidden">
          <div className="w-72 shrink-0 overflow-y-auto border-r border-zinc-200 bg-white p-3">
            {unknownSpeakersList.length > 0 && (
              <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50/50 p-2">
                <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-amber-700">
                  <Volume2 className="h-3.5 w-3.5" />
                  <span>Unknown Speakers</span>
                  <span className="ml-auto">{unknownSpeakersList.length}</span>
                </div>
                <div className="space-y-1">
                  {unknownSpeakersList.map((u) => {
                    const key = `unk::${u.folderName}::${u.speakerId}`
                    return (
                      <div key={key} className="flex items-center gap-1.5 rounded-lg bg-white px-2 py-1.5 text-xs shadow-2xs">
                        <button
                          type="button"
                          onClick={() => void playVoiceClip(key, u.folderName, [u.speakerId], `${u.label} · ${u.title}`)}
                          title="Listen to identify"
                          className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full bg-amber-100 text-amber-800 hover:bg-amber-200">
                          {loadingClipKey === key ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : playingClipKey === key ? (
                            <Square className="h-2.5 w-2.5 fill-current" />
                          ) : (
                            <Play className="h-2.5 w-2.5 fill-current" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => jumpToMeeting(u.folderName)}
                          className="min-w-0 flex-1 cursor-pointer text-left">
                          <div className="truncate font-medium text-zinc-800">
                            {u.label} · {fmtDuration(u.durationSec)}
                          </div>
                          <div className="truncate text-[10px] text-zinc-400">{u.title}</div>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDismissUnknown(u.folderName, u.speakerId)}
                          title="Dismiss / delete unknown speaker"
                          className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-400 hover:bg-rose-50 hover:text-rose-600">
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
            {ROLE_ORDER.map((roleKey) => {
              const group = peopleByRole[roleKey] ?? []
              if (group.length === 0) return null
              const meta = ROLE_META[roleKey]
              return (
                <div key={roleKey} className="mb-4">
                  <div className="mb-1.5 flex items-center gap-1.5 px-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    <span className={`h-2 w-2 rounded-full ${meta.dot}`} />
                    <span>{meta.groupLabel}</span>
                    <span className="ml-auto">{group.length}</span>
                  </div>
                  <div className="space-y-0.5">
                    {group.map((p) => (
                      <button
                        key={p.name}
                        type="button"
                        onClick={() => setSelectedPerson(p.name)}
                        className={`flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-2 text-left text-sm transition ${
                          selectedPerson === p.name ? 'bg-blue-50 font-semibold text-blue-900' : 'text-zinc-700 hover:bg-zinc-50'
                        }`}>
                        <span className="truncate">{p.name}</span>
                        <span className="text-xs text-zinc-400">{p.meetingCount}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>

          <div className="flex-1 overflow-y-auto p-6">
            {activePerson ? (
              <div className="mx-auto max-w-3xl space-y-5">
                <div className="rounded-2xl border border-zinc-200 bg-white p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      {renamingPerson ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault()
                            void handleRenamePerson()
                          }}
                          className="flex items-center gap-1.5">
                          <input
                            autoFocus
                            value={renamePersonDraft}
                            onChange={(e) => setRenamePersonDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') setRenamingPerson(false)
                            }}
                            className="rounded-lg border border-blue-400 bg-white px-2.5 py-1 text-base font-semibold text-zinc-900 focus:outline-none"
                          />
                          <button
                            type="submit"
                            className="cursor-pointer rounded-lg bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700">
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => setRenamingPerson(false)}
                            className="cursor-pointer rounded-lg px-2 py-1 text-xs text-zinc-500 hover:bg-zinc-100">
                            Cancel
                          </button>
                        </form>
                      ) : (
                        <div className="flex items-center gap-2">
                          <h1 className="text-xl font-semibold text-zinc-900">{activePerson.name}</h1>
                          <button
                            type="button"
                            onClick={() => {
                              setRenamePersonDraft(activePerson.name)
                              setRenamingPerson(true)
                            }}
                            title="Rename or merge person"
                            className="cursor-pointer rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700">
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}
                      <p className="mt-0.5 text-xs text-zinc-500">
                        {activePerson.meetingCount} meeting(s) · Last met: {activePerson.lastMet || 'N/A'} · Voiceprint:{' '}
                        {activePerson.sampleCount} sample(s) ({activePerson.totalVoiceSec}s)
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {activePerson.voiceSamples[0] && (
                        <button
                          type="button"
                          onClick={() =>
                            void playVoiceClip(
                              `hdr::${activePerson.name}`,
                              activePerson.voiceSamples[0].source,
                              activePerson.voiceSamples[0].speakerIds,
                              activePerson.name,
                            )
                          }
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-100">
                          {loadingClipKey === `hdr::${activePerson.name}` ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : playingClipKey === `hdr::${activePerson.name}` ? (
                            <Square className="h-3 w-3 fill-current" />
                          ) : (
                            <Volume2 className="h-3.5 w-3.5" />
                          )}
                          <span>{playingClipKey === `hdr::${activePerson.name}` ? 'Stop' : 'Listen Voiceprint'}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleSavePerson()}
                        className="cursor-pointer rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-700">
                        {personSavedToast ? 'Saved ✓' : 'Save Profile'}
                      </button>
                      {confirmDeletePerson ? (
                        <div className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 py-1">
                          <button
                            type="button"
                            onClick={() => void handleDeletePerson()}
                            className="cursor-pointer rounded bg-rose-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-rose-700">
                            Confirm Delete
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeletePerson(false)}
                            className="cursor-pointer px-1 text-[11px] text-zinc-500 hover:text-zinc-800">
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeletePerson(true)}
                          title="Delete person and voiceprint"
                          className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-500 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600">
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>Delete</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-zinc-500">Relationship / Role</label>
                      <select
                        value={personRole}
                        onChange={(e) => {
                          const next = e.target.value
                          setPersonRole(next)
                          void savePersonFields(next, personTitle, personNotes)
                        }}
                        className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-sm">
                        {ROLE_ORDER.map((r) => (
                          <option key={r} value={r}>
                            {ROLE_META[r].label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-zinc-500">Title / Scope</label>
                      <input
                        value={personTitle}
                        onChange={(e) => setPersonTitle(e.target.value)}
                        onBlur={() => void savePersonFields(personRole, personTitle, personNotes)}
                        placeholder="e.g. Senior Engineer, PM"
                        className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-sm"
                      />
                    </div>
                  </div>

                  <div className="mt-3">
                    <label className="mb-1 block text-[11px] font-medium text-zinc-500">
                      Manager Notes / Perf &amp; Growth Log
                    </label>
                    <textarea
                      value={personNotes}
                      onChange={(e) => setPersonNotes(e.target.value)}
                      onBlur={() => void savePersonFields(personRole, personTitle, personNotes)}
                      rows={3}
                      placeholder="Track goals, achievements, coaching themes, or perf review highlights…"
                      className="w-full resize-none rounded-lg border border-zinc-200 bg-zinc-50 p-2.5 text-sm focus:border-blue-400 focus:bg-white focus:outline-none"
                    />
                  </div>
                </div>

                {/* Person's Voiceprint Samples */}
                {activePerson.voiceSamples.length > 0 && (
                  <div className="rounded-2xl border border-zinc-200 bg-white p-5">
                    <h2 className="mb-3 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-500">
                      <Volume2 className="h-3.5 w-3.5 text-blue-600" />
                      <span>Voiceprint Samples ({activePerson.voiceSamples.length})</span>
                    </h2>
                    <div className="space-y-2">
                      {activePerson.voiceSamples.map((s) => {
                        const key = `vp::${activePerson.name}::${s.source}`
                        return (
                          <div
                            key={s.source}
                            className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200/80 bg-zinc-50/50 px-3.5 py-2.5">
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-medium text-zinc-800" title={s.source}>
                                {s.source}
                              </div>
                              <div className="text-[11px] text-zinc-400">
                                {Math.round(s.durationSec)}s · {s.chunks} chunks · Speaker {s.speakerIds.join(',')}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => void playVoiceClip(key, s.source, s.speakerIds, `${activePerson.name} · ${s.source}`)}
                                disabled={loadingClipKey === key}
                                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:border-blue-300 hover:text-blue-700">
                                {loadingClipKey === key ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : playingClipKey === key ? (
                                  <Square className="h-3 w-3 fill-current text-blue-600" />
                                ) : (
                                  <Play className="h-3 w-3 fill-current text-blue-600" />
                                )}
                                <span>{playingClipKey === key ? 'Stop' : 'Listen'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteVoiceSample(activePerson.name, s.source)}
                                title="Remove this voiceprint sample"
                                className="inline-flex cursor-pointer items-center justify-center rounded-lg border border-zinc-200 bg-white p-1.5 text-zinc-400 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600">
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* Person's Meeting Timeline */}
                <div className="rounded-2xl border border-zinc-200 bg-white p-5">
                  <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-zinc-500">
                    Meeting Timeline with {activePerson.name}
                  </h2>
                  <div className="space-y-2.5">
                    {activePerson.meetings.map((m) => {
                      const meta = CATEGORY_META[m.category] ?? CATEGORY_META.other
                      return (
                        <button
                          key={m.folderName}
                          type="button"
                          onClick={() => jumpToMeeting(m.folderName)}
                          className="w-full cursor-pointer rounded-xl border border-zinc-200/80 p-3.5 text-left transition hover:border-blue-300 hover:bg-blue-50/30">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${meta.color}`}>
                                {meta.label}
                              </span>
                              <span className="text-sm font-semibold text-zinc-900">{m.title}</span>
                            </div>
                            <span className="text-xs text-zinc-400">
                              {m.date} · {fmtDuration(m.durationSec)}
                            </span>
                          </div>
                          {m.summary && <p className="mt-1.5 text-xs text-zinc-600">{m.summary}</p>}
                          {m.openFollowUps.length > 0 && (
                            <div className="mt-2 space-y-1">
                              {m.openFollowUps.map((f) => (
                                <div key={f.id} className="text-xs text-blue-700">
                                  ☐ {f.text} <span className="text-zinc-400">({f.owner})</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </button>
                      )
                    })}
                    {activePerson.meetings.length === 0 && (
                      <div className="text-xs text-zinc-400">No meetings recorded yet.</div>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-zinc-400">Select a person</div>
            )}
          </div>
        </div>
      )}

      {/* Search Tab */}
      {tab === 'search' && (
        <div className="flex flex-1 flex-col overflow-hidden p-6">
          <div className="mx-auto flex w-full max-w-4xl flex-col overflow-hidden">
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void handleSearch()
              }}
              className="flex flex-wrap gap-2 rounded-2xl border border-zinc-200 bg-white p-3 shadow-2xs">
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search across all meetings (e.g. roadmap, launch, Q3, action item)…"
                className="min-w-[240px] flex-1 rounded-lg border border-zinc-200 px-3 py-2 text-sm focus:border-blue-400 focus:outline-none"
              />
              <select
                value={searchSpeaker}
                onChange={(e) => setSearchSpeaker(e.target.value)}
                className="rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-sm">
                <option value="all">All Speakers</option>
                {knownNames.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
              <select
                value={searchCategory}
                onChange={(e) => setSearchCategory(e.target.value)}
                className="rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-sm">
                <option value="all">All Types</option>
                {Object.entries(CATEGORY_META).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v.label}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                className="cursor-pointer rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700">
                Search
              </button>
            </form>

            <div className="mt-4 flex-1 space-y-2 overflow-y-auto">
              {hits.map((h, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => jumpToMeeting(h.folderName, h.start)}
                  className="w-full cursor-pointer rounded-xl border border-zinc-200 bg-white p-3.5 text-left transition hover:border-blue-300 hover:bg-blue-50/30">
                  <div className="mb-1 flex items-center justify-between text-xs text-zinc-500">
                    <span className="font-semibold text-zinc-900">{h.meetingTitle}</span>
                    <span>
                      {h.date} · [{fmtTime(h.start)}]
                    </span>
                  </div>
                  <div className="text-xs font-medium text-blue-700">{h.speakerName}</div>
                  <p className="mt-1 text-sm text-zinc-700">{h.text}</p>
                </button>
              ))}
              {hits.length === 0 && query.trim() && (
                <div className="py-12 text-center text-sm text-zinc-400">No matches found. Press Enter to search.</div>
              )}
            </div>
          </div>
        </div>
      )}
      {/* Assistant Tab (kept mounted so switching tabs preserves state & in-flight requests) */}
      <div className={tab === 'assistant' ? 'flex flex-1 flex-col overflow-hidden' : 'hidden'}>
        <AssistantPanel
          activeMeeting={selectedFolder}
          onOpenSettings={() => setSettingsOpen(true)}
          onDataChanged={() => {
            void refreshAll()
            if (selectedFolder) void loadDetail(selectedFolder)
          }}
        />
      </div>
      {/* Settings Modal */}
      {settingsOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[1px]">
          <div className="w-full max-w-lg rounded-2xl border border-zinc-200 bg-white p-5 shadow-xl">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-zinc-900">WhoSpoke Settings</h2>
                <p className="text-xs text-zinc-500">Saved to ~/.config/who-spoke/config.json</p>
              </div>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="cursor-pointer rounded-lg p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-medium text-zinc-600">Your Name (Self Name for Dual-Track Mic)</label>
                <input
                  value={appConfig.selfName ?? ''}
                  onChange={(e) => setAppConfig({ ...appConfig, selfName: e.target.value })}
                  placeholder="Me"
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-sm focus:border-blue-400 focus:bg-white focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block font-medium text-zinc-600">Recordings Directory</label>
                <input
                  value={appConfig.recordingsDir ?? ''}
                  onChange={(e) => setAppConfig({ ...appConfig, recordingsDir: e.target.value })}
                  placeholder="~/Documents/WhoSpoke"
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 font-mono text-xs focus:border-blue-400 focus:bg-white focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block font-medium text-zinc-600">Data Directory (Voiceprints, People &amp; Notes)</label>
                <input
                  value={appConfig.dataDir ?? ''}
                  onChange={(e) => setAppConfig({ ...appConfig, dataDir: e.target.value })}
                  placeholder="~/.who-spoke/data"
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 font-mono text-xs focus:border-blue-400 focus:bg-white focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block font-medium text-zinc-600">
                  CLI Wrapper Prefix <span className="font-normal text-zinc-400">(optional, for Claude / Antigravity / Codex)</span>
                </label>
                <input
                  value={wrapperDraft}
                  onChange={(e) => setWrapperDraft(e.target.value)}
                  placeholder="Optional (leave blank to run CLI directly)"
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 font-mono text-xs focus:border-blue-400 focus:bg-white focus:outline-none"
                />
                <label className="mt-2 flex cursor-pointer items-center gap-2 text-[11px] text-zinc-600 select-none">
                  <input
                    type="checkbox"
                    checked={Boolean(appConfig.cliAutoApprove)}
                    onChange={(e) => setAppConfig({ ...appConfig, cliAutoApprove: e.target.checked })}
                    className="rounded border-zinc-300"
                  />
                  <span>Auto-approve local CLI agent actions (skip permission prompts)</span>
                </label>
              </div>

              <div className="border-t border-zinc-200 pt-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-semibold text-zinc-700">Assistant · Ollama / API Key</span>
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        setAppConfig({ ...appConfig, llmBaseUrl: 'http://localhost:11434/v1', llmModel: 'qwen2.5:7b', llmApiKey: '' })
                      }
                      className="cursor-pointer rounded border border-zinc-200 px-1.5 py-0.5 text-[10px] text-zinc-600 hover:bg-zinc-50">
                      Ollama
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setAppConfig({ ...appConfig, llmBaseUrl: 'http://localhost:1234/v1', llmModel: 'local-model', llmApiKey: '' })
                      }
                      className="cursor-pointer rounded border border-zinc-200 px-1.5 py-0.5 text-[10px] text-zinc-600 hover:bg-zinc-50">
                      LM Studio
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setAppConfig({ ...appConfig, llmBaseUrl: 'https://api.anthropic.com/v1', llmModel: 'claude-sonnet-4-5' })
                      }
                      className="cursor-pointer rounded border border-zinc-200 px-1.5 py-0.5 text-[10px] text-zinc-600 hover:bg-zinc-50">
                      Claude
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setAppConfig({
                          ...appConfig,
                          llmBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
                          llmModel: 'gemini-2.5-flash',
                        })
                      }
                      className="cursor-pointer rounded border border-zinc-200 px-1.5 py-0.5 text-[10px] text-zinc-600 hover:bg-zinc-50">
                      Gemini
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setAppConfig({ ...appConfig, llmBaseUrl: 'https://api.openai.com/v1', llmModel: 'gpt-4o-mini' })
                      }
                      className="cursor-pointer rounded border border-zinc-200 px-1.5 py-0.5 text-[10px] text-zinc-600 hover:bg-zinc-50">
                      OpenAI
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-500">Base URL</label>
                    <input
                      value={appConfig.llmBaseUrl ?? ''}
                      onChange={(e) => setAppConfig({ ...appConfig, llmBaseUrl: e.target.value })}
                      placeholder="http://localhost:11434/v1"
                      className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 font-mono text-xs focus:border-blue-400 focus:bg-white focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-500">Model</label>
                    <input
                      value={appConfig.llmModel ?? ''}
                      onChange={(e) => setAppConfig({ ...appConfig, llmModel: e.target.value })}
                      placeholder="qwen2.5:7b"
                      className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 font-mono text-xs focus:border-blue-400 focus:bg-white focus:outline-none"
                    />
                  </div>
                </div>
                <div className="mt-2">
                  <label className="mb-1 block text-[11px] text-zinc-500">API Key (leave blank for local Ollama / LM Studio)</label>
                  <input
                    type="password"
                    value={appConfig.llmApiKey ?? ''}
                    onChange={(e) => setAppConfig({ ...appConfig, llmApiKey: e.target.value })}
                    placeholder="Optional (sk-...)"
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 font-mono text-xs focus:border-blue-400 focus:bg-white focus:outline-none"
                  />
                </div>
              </div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="cursor-pointer rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50">
                Close
              </button>
              <button
                type="button"
                onClick={() => void handleSaveConfig()}
                className="cursor-pointer rounded-lg bg-zinc-900 px-4 py-1.5 text-xs font-medium text-white hover:bg-zinc-700">
                {configSaved ? 'Saved ✓' : 'Save Settings'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Full-window Drag & Drop Audio Import Overlay */}
      {draggingAudio && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-blue-600/10 backdrop-blur-[2px]">
          <div className="flex flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-blue-500 bg-white/95 px-10 py-8 shadow-xl">
            <Upload className="h-10 w-10 text-blue-600" />
            <div className="text-base font-semibold text-zinc-900">Drop audio to import &amp; analyze</div>
            <div className="text-xs text-zinc-500">Supports .m4a / .mp3 / .wav / .mp4 / .flac · MLX transcription + diarization + voiceprint ID</div>
          </div>
        </div>
      )}
      {/* Floating Voiceprint Audio Player Bar (play / pause / scrub up to 60s) */}
      {activeClip && (
        <div className="fixed right-5 bottom-5 z-50 flex w-96 flex-col gap-1.5 rounded-2xl border border-zinc-200 bg-white/95 p-3 shadow-lg backdrop-blur">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-zinc-800">
              <Volume2 className="h-3.5 w-3.5 shrink-0 text-blue-600" />
              <span className="truncate">{activeClip.label}</span>
            </span>
            <button
              type="button"
              onClick={stopClip}
              className="cursor-pointer rounded-md p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
              aria-label="Close voice player">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <audio key={activeClip.key} src={activeClip.url} controls autoPlay className="h-8 w-full" />
        </div>
      )}
    </div>
  )
}
