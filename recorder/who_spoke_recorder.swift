import Foundation
import AVFoundation
import CoreAudio
import AudioToolbox

// MARK: - Simple 16kHz Mono 16-bit PCM WAV Writer

final class Mono16kWavWriter {
    private let url: URL
    private let fileHandle: FileHandle
    private var dataBytes: UInt32 = 0
    private let lock = NSLock()
    private var closed = false

    init(url: URL) throws {
        self.url = url
        FileManager.default.createFile(atPath: url.path, contents: nil)
        self.fileHandle = try FileHandle(forWritingTo: url)
        self.fileHandle.write(Self.makeHeader(dataBytes: 0, sampleRate: 16000))
    }

    func appendFloatSamples(_ samples: [Float]) {
        guard !samples.isEmpty else { return }
        var pcm = Data(capacity: samples.count * 2)
        for s in samples {
            let clamped = max(-1.0, min(1.0, s))
            var v = Int16(clamped * 32767.0).littleEndian
            withUnsafeBytes(of: &v) { pcm.append(contentsOf: $0) }
        }
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return }
        fileHandle.write(pcm)
        dataBytes &+= UInt32(pcm.count)
    }

    func appendSilence(samples: Int) {
        guard samples > 0 else { return }
        let zeros = Data(count: samples * 2)
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return }
        fileHandle.write(zeros)
        dataBytes &+= UInt32(zeros.count)
    }

    func close() {
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return }
        closed = true
        do {
            try fileHandle.seek(toOffset: 0)
            fileHandle.write(Self.makeHeader(dataBytes: dataBytes, sampleRate: 16000))
            try fileHandle.close()
        } catch {
            // best effort
        }
    }

    private static func makeHeader(dataBytes: UInt32, sampleRate: UInt32) -> Data {
        var header = Data()
        let channels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let byteRate: UInt32 = sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign: UInt16 = channels * (bitsPerSample / 8)
        let riffSize: UInt32 = 36 &+ dataBytes

        func appendLE<T: FixedWidthInteger>(_ value: T) {
            var le = value.littleEndian
            withUnsafeBytes(of: &le) { header.append(contentsOf: $0) }
        }

        header.append(contentsOf: "RIFF".utf8)
        appendLE(riffSize)
        header.append(contentsOf: "WAVE".utf8)
        header.append(contentsOf: "fmt ".utf8)
        appendLE(UInt32(16))
        appendLE(UInt16(1)) // PCM
        appendLE(channels)
        appendLE(sampleRate)
        appendLE(byteRate)
        appendLE(blockAlign)
        appendLE(bitsPerSample)
        header.append(contentsOf: "data".utf8)
        appendLE(dataBytes)
        return header
    }
}

// MARK: - Linear Resampler to 16kHz Mono

final class LinearResampler {
    private var phase: Double = 0.0
    private var lastSample: Float = 0.0
    private let targetRate: Double = 16000.0

    func reset() {
        phase = 0.0
        lastSample = 0.0
    }

    func process(monoInput: [Float], inputRate: Double) -> [Float] {
        guard !monoInput.isEmpty, inputRate > 0 else { return [] }
        if abs(inputRate - targetRate) < 1.0 {
            lastSample = monoInput[monoInput.count - 1]
            return monoInput
        }
        let step = inputRate / targetRate
        var out: [Float] = []
        out.reserveCapacity(Int(Double(monoInput.count) / step) + 2)
        var pos = phase
        let n = monoInput.count
        while pos < Double(n) {
            let idx = Int(pos)
            let frac = Float(pos - Double(idx))
            let s0: Float = idx == 0 ? lastSample : monoInput[idx - 1]
            let s1: Float = monoInput[idx]
            out.append(s0 + (s1 - s0) * frac)
            pos += step
        }
        phase = pos - Double(n)
        lastSample = monoInput[n - 1]
        return out
    }
}

// MARK: - Level Meter Helper

final class AtomicMeter {
    private let lock = NSLock()
    private var level: Float = 0.0

    func update(samples: [Float]) {
        guard !samples.isEmpty else { return }
        var sumSq: Float = 0.0
        for s in samples { sumSq += s * s }
        let rms = sqrt(sumSq / Float(samples.count))
        let scaled = min(1.0, rms * 4.0)
        lock.lock()
        level = max(scaled, level * 0.6)
        lock.unlock()
    }

    func readAndDecay() -> Float {
        lock.lock()
        let v = level
        level *= 0.5
        lock.unlock()
        return v
    }
}

// MARK: - Core Audio Process Tap System Audio Recorder (macOS 14.2+)

@available(macOS 14.2, *)
final class SystemAudioTapRecorder {
    private var tapID: AudioObjectID = kAudioObjectUnknown
    private var aggregateDeviceID: AudioObjectID = kAudioObjectUnknown
    private var ioProcID: AudioDeviceIOProcID?
    private let writer: Mono16kWavWriter
    private let resampler = LinearResampler()
    private let meter: AtomicMeter
    private var sampleRate: Double = 48000.0
    private var channels: Int = 2

    init(writer: Mono16kWavWriter, meter: AtomicMeter) {
        self.writer = writer
        self.meter = meter
    }

    func start() throws {
        let tapDesc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
        tapDesc.name = "WhoSpoke System Audio Tap"
        tapDesc.isPrivate = true
        tapDesc.muteBehavior = .unmuted

        var createdTapID: AudioObjectID = kAudioObjectUnknown
        var err = AudioHardwareCreateProcessTap(tapDesc, &createdTapID)
        guard err == noErr else {
            throw NSError(domain: "WhoSpokeRecorder", code: Int(err), userInfo: [
                NSLocalizedDescriptionKey: "AudioHardwareCreateProcessTap failed (OSStatus \(err)). Check System Audio Recording permission."
            ])
        }
        self.tapID = createdTapID

        // Read tap UID
        var tapUID: Unmanaged<CFString>?
        var uidSize = UInt32(MemoryLayout<CFString?>.size)
        var uidAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        err = AudioObjectGetPropertyData(tapID, &uidAddr, 0, nil, &uidSize, &tapUID)
        guard err == noErr, let uidStr = tapUID?.takeRetainedValue() as String? else {
            throw NSError(domain: "WhoSpokeRecorder", code: Int(err), userInfo: [
                NSLocalizedDescriptionKey: "Failed to read tap UID (OSStatus \(err))"
            ])
        }

        // Read tap stream format
        var asbd = AudioStreamBasicDescription()
        var asbdSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var fmtAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        if AudioObjectGetPropertyData(tapID, &fmtAddr, 0, nil, &asbdSize, &asbd) == noErr {
            if asbd.mSampleRate > 0 { self.sampleRate = asbd.mSampleRate }
            if asbd.mChannelsPerFrame > 0 { self.channels = Int(asbd.mChannelsPerFrame) }
        }

        // Create private aggregate device containing the tap
        let aggUID = "com.whospoke.tap.aggregate.\(UUID().uuidString)"
        let aggDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey: "WhoSpoke Tap Aggregate",
            kAudioAggregateDeviceUIDKey: aggUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceTapListKey: [
                [
                    kAudioSubTapUIDKey: uidStr,
                    kAudioSubTapDriftCompensationKey: true,
                ]
            ],
        ]

        var createdAggID: AudioObjectID = kAudioObjectUnknown
        err = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &createdAggID)
        guard err == noErr else {
            throw NSError(domain: "WhoSpokeRecorder", code: Int(err), userInfo: [
                NSLocalizedDescriptionKey: "AudioHardwareCreateAggregateDevice failed (OSStatus \(err))"
            ])
        }
        self.aggregateDeviceID = createdAggID

        // Query actual nominal sample rate of aggregate device
        var nomSR: Float64 = 0
        var nomSize = UInt32(MemoryLayout<Float64>.size)
        var srAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        if AudioObjectGetPropertyData(aggregateDeviceID, &srAddr, 0, nil, &nomSize, &nomSR) == noErr && nomSR > 0 {
            self.sampleRate = nomSR
        }

        let ioQueue = DispatchQueue(label: "com.whospoke.sysaudio.io")
        var procID: AudioDeviceIOProcID?
        err = AudioDeviceCreateIOProcIDWithBlock(&procID, aggregateDeviceID, ioQueue) { [weak self] _, inInputData, _, _, _ in
            guard let self = self else { return }
            let bufList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
            guard let first = bufList.first, let mData = first.mData, first.mDataByteSize > 0 else { return }

            let floatCount = Int(first.mDataByteSize) / MemoryLayout<Float>.size
            let ch = max(1, Int(first.mNumberChannels))
            let frames = floatCount / ch
            guard frames > 0 else { return }

            let ptr = mData.bindMemory(to: Float.self, capacity: floatCount)
            var mono = [Float](repeating: 0.0, count: frames)
            if bufList.count >= 2 && ch == 1 {
                // Non-interleaved stereo
                let ptr2 = bufList[1].mData?.bindMemory(to: Float.self, capacity: frames)
                for i in 0..<frames {
                    let r = ptr2?[i] ?? ptr[i]
                    mono[i] = 0.5 * (ptr[i] + r)
                }
            } else if ch > 1 {
                // Interleaved multi-channel
                let inv = 1.0 / Float(ch)
                for i in 0..<frames {
                    var sum: Float = 0.0
                    let base = i * ch
                    for c in 0..<ch { sum += ptr[base + c] }
                    mono[i] = sum * inv
                }
            } else {
                for i in 0..<frames { mono[i] = ptr[i] }
            }

            self.meter.update(samples: mono)
            let resampled = self.resampler.process(monoInput: mono, inputRate: self.sampleRate)
            self.writer.appendFloatSamples(resampled)
        }
        guard err == noErr, let validProcID = procID else {
            throw NSError(domain: "WhoSpokeRecorder", code: Int(err), userInfo: [
                NSLocalizedDescriptionKey: "AudioDeviceCreateIOProcIDWithBlock failed (OSStatus \(err))"
            ])
        }
        self.ioProcID = validProcID

        err = AudioDeviceStart(aggregateDeviceID, validProcID)
        guard err == noErr else {
            throw NSError(domain: "WhoSpokeRecorder", code: Int(err), userInfo: [
                NSLocalizedDescriptionKey: "AudioDeviceStart failed (OSStatus \(err))"
            ])
        }
    }

    func stop() {
        if let proc = ioProcID, aggregateDeviceID != kAudioObjectUnknown {
            AudioDeviceStop(aggregateDeviceID, proc)
            AudioDeviceDestroyIOProcID(aggregateDeviceID, proc)
            ioProcID = nil
        }
        if aggregateDeviceID != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(aggregateDeviceID)
            aggregateDeviceID = kAudioObjectUnknown
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = kAudioObjectUnknown
        }
    }
}

// MARK: - Microphone Recorder via AVAudioEngine (with automatic route-change recovery)

final class MicRecorder {
    private var engine = AVAudioEngine()
    private let writer: Mono16kWavWriter
    private let resampler = LinearResampler()
    private let meter: AtomicMeter
    private let controlQueue = DispatchQueue(label: "com.whospoke.mic.control")
    private let stateLock = NSLock()
    private var configObserver: NSObjectProtocol?
    private var watchdog: DispatchSourceTimer?
    private var stopped = false
    private var restarting = false
    private var lastCallbackAt = Date()

    init(writer: Mono16kWavWriter, meter: AtomicMeter) {
        self.writer = writer
        self.meter = meter
    }

    func start() throws {
        try attachAndStartEngine(padGap: false)
        startWatchdog()
    }

    private func attachAndStartEngine(padGap: Bool) throws {
        let newEngine = AVAudioEngine()
        let input = newEngine.inputNode
        let fmt = input.outputFormat(forBus: 0)
        guard fmt.sampleRate > 0 && fmt.channelCount > 0 else {
            throw NSError(domain: "WhoSpokeRecorder", code: -1, userInfo: [
                NSLocalizedDescriptionKey: "No valid microphone input format available."
            ])
        }

        if padGap {
            stateLock.lock()
            let gap = Date().timeIntervalSince(lastCallbackAt)
            stateLock.unlock()
            if gap > 0.05 && gap < 120.0 {
                writer.appendSilence(samples: Int(gap * 16000.0))
            }
        }

        resampler.reset()
        let inSR = fmt.sampleRate
        input.installTap(onBus: 0, bufferSize: 2048, format: fmt) { [weak self] buffer, _ in
            guard let self = self, let chData = buffer.floatChannelData else { return }
            let frames = Int(buffer.frameLength)
            let ch = Int(buffer.format.channelCount)
            guard frames > 0 else { return }

            var mono = [Float](repeating: 0.0, count: frames)
            if ch == 1 {
                let p = chData[0]
                for i in 0..<frames { mono[i] = p[i] }
            } else {
                let inv = 1.0 / Float(ch)
                for i in 0..<frames {
                    var s: Float = 0.0
                    for c in 0..<ch { s += chData[c][i] }
                    mono[i] = s * inv
                }
            }
            self.stateLock.lock()
            self.lastCallbackAt = Date()
            self.stateLock.unlock()
            self.meter.update(samples: mono)
            let resampled = self.resampler.process(monoInput: mono, inputRate: inSR)
            self.writer.appendFloatSamples(resampled)
        }

        if let obs = configObserver {
            NotificationCenter.default.removeObserver(obs)
        }
        configObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: newEngine,
            queue: nil
        ) { [weak self] _ in
            self?.scheduleRestart(reason: "audio device configuration changed")
        }

        newEngine.prepare()
        try newEngine.start()
        self.engine = newEngine
        stateLock.lock()
        self.lastCallbackAt = Date()
        stateLock.unlock()
    }

    private func startWatchdog() {
        let t = DispatchSource.makeTimerSource(queue: controlQueue)
        t.schedule(deadline: .now() + 2.0, repeating: 2.0)
        t.setEventHandler { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            let isStopped = self.stopped
            let isRestarting = self.restarting
            let silentSec = Date().timeIntervalSince(self.lastCallbackAt)
            self.stateLock.unlock()
            if isStopped || isRestarting { return }
            if !self.engine.isRunning || silentSec > 2.5 {
                self.scheduleRestart(reason: "mic stream stalled (\(String(format: "%.1f", silentSec))s)")
            }
        }
        t.resume()
        self.watchdog = t
    }

    private func scheduleRestart(reason: String) {
        controlQueue.async { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            if self.stopped || self.restarting {
                self.stateLock.unlock()
                return
            }
            self.restarting = true
            self.stateLock.unlock()

            stderrPrint("[info] Reconnecting microphone (\(reason))...")
            self.engine.inputNode.removeTap(onBus: 0)
            self.engine.stop()

            for attempt in 1...6 {
                Thread.sleep(forTimeInterval: attempt == 1 ? 0.35 : 0.6)
                self.stateLock.lock()
                let isStopped = self.stopped
                self.stateLock.unlock()
                if isStopped { break }
                do {
                    try self.attachAndStartEngine(padGap: true)
                    stderrPrint("[info] Microphone reconnected on attempt \(attempt).")
                    break
                } catch {
                    stderrPrint("[warn] Mic reconnect attempt \(attempt) failed: \(error.localizedDescription)")
                }
            }

            self.stateLock.lock()
            self.restarting = false
            self.stateLock.unlock()
        }
    }

    func stop() {
        stateLock.lock()
        stopped = true
        stateLock.unlock()
        watchdog?.cancel()
        watchdog = nil
        if let obs = configObserver {
            NotificationCenter.default.removeObserver(obs)
            configObserver = nil
        }
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
}

// MARK: - Meeting Mic Detection (macOS 14.2+ CoreAudio Process List)

let MEETING_APP_NAMES: [String: String] = [
    "us.zoom.xos": "Zoom",
    "us.zoom.cpthost": "Zoom",
    "com.google.chrome": "Chrome",
    "com.google.chrome.canary": "Chrome",
    "company.thebrowser.browser": "Arc",
    "com.apple.safari": "Safari",
    "com.microsoft.edgemac": "Edge",
    "org.mozilla.firefox": "Firefox",
    "com.brave.browser": "Brave",
    "com.tinyspeck.slackmacgap": "Slack",
    "com.microsoft.teams": "Teams",
    "com.microsoft.teams2": "Teams",
    "com.apple.facetime": "FaceTime",
    "com.apple.avconferenced": "FaceTime",
    "com.cisco.webexmeetingsapp": "Webex",
    "cisco-systems.spark": "Webex",
    "com.hnc.discord": "Discord",
    "com.electron.lark": "Lark",
    "com.bytedance.feishu": "Feishu",
    "com.larksuite.larkapp": "Lark",
    "com.tencent.xinwechat": "WeChat",
    "com.alibaba.dingtalkmac": "DingTalk",
    "com.tencent.meeting": "Tencent Meeting",
    "com.tencent.voovmeeting": "VooV Meeting",
]

func detectMeetingMicApps() -> [[String: String]] {
    var result: [[String: String]] = []
    var seen = Set<String>()
    if #available(macOS 14.2, *) {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr,
              size > 0 else {
            return result
        }
        let count = Int(size) / MemoryLayout<AudioObjectID>.size
        var procs = [AudioObjectID](repeating: 0, count: count)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &procs) == noErr else {
            return result
        }
        for pidObj in procs {
            var runningIn: UInt32 = 0
            var s1 = UInt32(MemoryLayout<UInt32>.size)
            var a1 = AudioObjectPropertyAddress(
                mSelector: kAudioProcessPropertyIsRunningInput,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            guard AudioObjectGetPropertyData(pidObj, &a1, 0, nil, &s1, &runningIn) == noErr, runningIn != 0 else {
                continue
            }
            var bid: Unmanaged<CFString>?
            var s2 = UInt32(MemoryLayout<CFString?>.size)
            var a2 = AudioObjectPropertyAddress(
                mSelector: kAudioProcessPropertyBundleID,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            guard AudioObjectGetPropertyData(pidObj, &a2, 0, nil, &s2, &bid) == noErr,
                  let bundleRaw = bid?.takeRetainedValue() as String? else {
                continue
            }
            let lower = bundleRaw.lowercased()
            if lower.contains("who-spoke") || lower.contains("whospoke") {
                continue
            }
            if let appName = MEETING_APP_NAMES[lower], !seen.contains(appName) {
                seen.insert(appName)
                result.append(["bundleId": bundleRaw, "appName": appName])
            }
        }
    }
    return result
}

// MARK: - Main Entrypoint

func stderrPrint(_ msg: String) {
    FileHandle.standardError.write(Data((msg + "\n").utf8))
}

func stdoutPrint(_ msg: String) {
    FileHandle.standardOutput.write(Data((msg + "\n").utf8))
    fflush(stdout)
}

if CommandLine.arguments.contains("--detect-mic") {
    let apps = detectMeetingMicApps()
    if let data = try? JSONSerialization.data(withJSONObject: apps),
       let jsonStr = String(data: data, encoding: .utf8) {
        stdoutPrint(jsonStr)
    } else {
        stdoutPrint("[]")
    }
    exit(0)
}

var outDirPath: String?
var i = 1
while i < CommandLine.arguments.count {
    if CommandLine.arguments[i] == "--out-dir", i + 1 < CommandLine.arguments.count {
        outDirPath = CommandLine.arguments[i + 1]
        i += 2
    } else {
        i += 1
    }
}

guard let outDir = outDirPath else {
    stderrPrint("Usage: who-spoke-recorder --out-dir <directory> | --detect-mic")
    exit(1)
}

let outURL = URL(fileURLWithPath: outDir, isDirectory: true)
try FileManager.default.createDirectory(at: outURL, withIntermediateDirectories: true)

let micWriter = try Mono16kWavWriter(url: outURL.appendingPathComponent("mic.wav"))
let sysWriter = try Mono16kWavWriter(url: outURL.appendingPathComponent("system.wav"))
let micMeter = AtomicMeter()
let sysMeter = AtomicMeter()

let micRecorder = MicRecorder(writer: micWriter, meter: micMeter)
var micActive = false
do {
    try micRecorder.start()
    micActive = true
} catch {
    stderrPrint("[warn] Mic capture unavailable: \(error.localizedDescription)")
}

var sysRecorder: AnyObject? = nil
var sysActive = false
if #available(macOS 14.2, *) {
    let sr = SystemAudioTapRecorder(writer: sysWriter, meter: sysMeter)
    do {
        try sr.start()
        sysRecorder = sr
        sysActive = true
    } catch {
        stderrPrint("[warn] System audio capture unavailable: \(error.localizedDescription)")
    }
}

if !micActive && !sysActive {
    stderrPrint("[error] Neither microphone nor system audio could be started.")
    micWriter.close()
    sysWriter.close()
    exit(2)
}

let startTime = Date()
var shouldStop = false
let stopLock = NSLock()

func requestStop() {
    stopLock.lock()
    let already = shouldStop
    shouldStop = true
    stopLock.unlock()
    if already { return }

    if micActive { micRecorder.stop() }
    if #available(macOS 14.2, *), let sr = sysRecorder as? SystemAudioTapRecorder {
        sr.stop()
    }
    micWriter.close()
    sysWriter.close()
    stdoutPrint("{\"event\":\"stopped\",\"elapsed\":\(String(format: "%.2f", Date().timeIntervalSince(startTime)))}")
    exit(0)
}

// Handle SIGTERM / SIGINT cleanly
signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)
let sigIntSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigIntSrc.setEventHandler { requestStop() }
sigIntSrc.resume()
let sigTermSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigTermSrc.setEventHandler { requestStop() }
sigTermSrc.resume()

// Also allow stopping via stdin ("stop" or EOF)
DispatchQueue.global(qos: .utility).async {
    while let line = readLine() {
        if line.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "stop" {
            DispatchQueue.main.async { requestStop() }
            return
        }
    }
    DispatchQueue.main.async { requestStop() }
}

stdoutPrint("{\"event\":\"started\",\"micActive\":\(micActive),\"sysActive\":\(sysActive)}")

let timer = DispatchSource.makeTimerSource(queue: .main)
timer.schedule(deadline: .now() + 0.25, repeating: 0.25)
timer.setEventHandler {
    let elapsed = Date().timeIntervalSince(startTime)
    let m = micMeter.readAndDecay()
    let s = sysMeter.readAndDecay()
    stdoutPrint("{\"event\":\"meter\",\"elapsed\":\(String(format: "%.2f", elapsed)),\"micLevel\":\(String(format: "%.3f", m)),\"sysLevel\":\(String(format: "%.3f", s)),\"micActive\":\(micActive ? "true" : "false"),\"sysActive\":\(sysActive ? "true" : "false")}")
}
timer.resume()

RunLoop.main.run()
