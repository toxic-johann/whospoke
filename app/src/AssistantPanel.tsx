import { invoke } from '@tauri-apps/api/core'
import { Bot, Check, Copy, Loader2, Mic, RotateCcw, Send, Settings, Square, User } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { WavRecorder } from './voiceRecorder'

type AssistantEngine = 'claude' | 'agy' | 'codex' | 'api'

interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'error'
  text: string
  viaVoice?: boolean
  engine?: AssistantEngine
}

interface AgyReply {
  reply: string
  conversationId?: string | null
}

const ENGINES: { key: AssistantEngine; label: string }[] = [
  { key: 'api', label: 'Ollama / API' },
  { key: 'claude', label: 'Claude Code' },
  { key: 'agy', label: 'Antigravity' },
  { key: 'codex', label: 'Codex' },
]

const QUICK_PROMPTS = [
  'Summarize the key decisions and action items from my latest 1-on-1',
  'Prepare a pre-meeting brief for my next 1-on-1 with Alex',
  'Check if there are any new recordings with unidentified speakers',
  'List all open follow-ups across my recent meetings',
]

const STORAGE_KEY = 'who_spoke_assistant_v1'

function loadSavedChat(): { engine: AssistantEngine; conversationId: string | null; messages: ChatMessage[] } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { engine: 'api', conversationId: null, messages: [] }
    const parsed = JSON.parse(raw)
    return {
      engine:
        parsed.engine === 'claude' || parsed.engine === 'agy' || parsed.engine === 'codex' || parsed.engine === 'api'
          ? parsed.engine
          : 'api',
      conversationId: typeof parsed.conversationId === 'string' ? parsed.conversationId : null,
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
    }
  } catch {
    return { engine: 'api', conversationId: null, messages: [] }
  }
}

export function AssistantPanel({
  activeMeeting,
  onDataChanged,
  onOpenSettings,
}: {
  activeMeeting: string | null
  onDataChanged: () => void
  onOpenSettings?: () => void
}) {
  const initial = loadSavedChat()
  const [engine, setEngine] = useState<AssistantEngine>(initial.engine)
  const [messages, setMessages] = useState<ChatMessage[]>(initial.messages)
  const [input, setInput] = useState('')
  const [conversationId, setConversationId] = useState<string | null>(initial.conversationId)
  const [recording, setRecording] = useState(false)
  const [recordSec, setRecordSec] = useState(0)
  const [transcribing, setTranscribing] = useState(false)
  const [thinking, setThinking] = useState(false)
  const [autoSendVoice, setAutoSendVoice] = useState(true)
  const [includePeopleContext, setIncludePeopleContext] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const recorderRef = useRef<WavRecorder | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const hydratedRef = useRef(false)

  // Hydrate persistent chat history from data/assistant_history.json on mount
  useEffect(() => {
    void invoke<string | null>('load_assistant_history')
      .then((raw) => {
        if (raw) {
          const parsed = JSON.parse(raw)
          if (parsed.engine === 'agy' || parsed.engine === 'codex' || parsed.engine === 'api' || parsed.engine === 'claude') {
            setEngine(parsed.engine)
          }
          if (typeof parsed.conversationId === 'string') setConversationId(parsed.conversationId)
          if (Array.isArray(parsed.messages)) setMessages(parsed.messages)
        }
      })
      .catch(() => {})
      .finally(() => {
        hydratedRef.current = true
      })
  }, [])

  useEffect(() => {
    const payload = JSON.stringify({ engine, conversationId, messages })
    try {
      localStorage.setItem(STORAGE_KEY, payload)
    } catch {
      // ignore storage quota errors
    }
    if (hydratedRef.current) {
      void invoke('save_assistant_history', { dataJson: payload }).catch(() => {})
    }
  }, [engine, conversationId, messages])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, thinking, transcribing])

  useEffect(() => {
    if (!recording) {
      setRecordSec(0)
      return
    }
    const timer = setInterval(() => setRecordSec((s) => s + 1), 1000)
    return () => clearInterval(timer)
  }, [recording])

  async function sendToAgy(text: string, viaVoice = false) {
    const trimmed = text.trim()
    if (!trimmed || thinking) return
    const currentEngine = engine
    setMessages((prev) => [...prev, { id: `u-${Date.now()}`, role: 'user', text: trimmed, viaVoice }])
    setInput('')
    setThinking(true)
    try {
      const res = await invoke<AgyReply>('ask_assistant', {
        engine: currentEngine,
        prompt: trimmed,
        conversationId,
        activeMeeting,
        includePeopleContext,
      })
      if (res.conversationId) setConversationId(res.conversationId)
      setMessages((prev) => [
        ...prev,
        { id: `a-${Date.now()}`, role: 'assistant', text: res.reply || '(Done)', engine: currentEngine },
      ])
      onDataChanged()
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        { id: `e-${Date.now()}`, role: 'error', text: String(err) },
      ])
    } finally {
      setThinking(false)
    }
  }

  async function toggleRecording() {
    if (transcribing || thinking) return
    if (!recording) {
      try {
        const rec = new WavRecorder()
        await rec.start()
        recorderRef.current = rec
        setRecording(true)
      } catch (err) {
        setMessages((prev) => [
          ...prev,
          { id: `e-${Date.now()}`, role: 'error', text: `Microphone access failed: ${String(err)}` },
        ])
      }
      return
    }

    setRecording(false)
    setTranscribing(true)
    try {
      const rec = recorderRef.current
      recorderRef.current = null
      if (!rec) return
      const audioBase64 = await rec.stopToWavBase64()
      const text = await invoke<string>('transcribe_voice', { audioBase64 })
      if (!text.trim()) {
        setMessages((prev) => [
          ...prev,
          { id: `e-${Date.now()}`, role: 'error', text: 'No speech detected. Try speaking a bit closer to the mic.' },
        ])
        return
      }
      if (autoSendVoice) {
        await sendToAgy(text, true)
      } else {
        setInput((prev) => (prev ? `${prev} ${text}` : text))
      }
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        { id: `e-${Date.now()}`, role: 'error', text: `Voice transcription failed: ${String(err)}` },
      ])
    } finally {
      setTranscribing(false)
    }
  }

  function resetChat() {
    setMessages([])
    setConversationId(null)
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-zinc-50/40">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 bg-white px-6 py-3.5">
        <div>
          <h1 className="text-base font-semibold text-zinc-900">Voice &amp; Text Assistant</h1>
          <p className="text-xs text-zinc-500">
            Offline Voice Input (SenseVoiceSmall) →{' '}
            <code className="rounded bg-zinc-100 px-1">
              {engine === 'api'
                ? 'Ollama / Custom API'
                : engine === 'agy'
                  ? 'Antigravity CLI'
                  : engine === 'codex'
                    ? 'Codex CLI'
                    : 'Claude Code CLI'}
            </code>
            <span className="ml-1.5 text-[11px] text-zinc-400">
              {engine === 'api' ? '(100% local with Ollama/LM Studio, or external API)' : '(uses your CLI provider)'}
            </span>
            {activeMeeting && (
              <>
                {' '}
                · Context: <span className="font-medium text-zinc-700">{activeMeeting}</span>
              </>
            )}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div className="inline-flex rounded-lg border border-zinc-200 bg-zinc-100 p-0.5">
            {ENGINES.map((item) => (
              <button
                key={item.key}
                type="button"
                disabled={thinking}
                onClick={() => {
                  if (item.key !== engine) {
                    setEngine(item.key)
                    setConversationId(null)
                  }
                }}
                className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  engine === item.key ? 'bg-white text-zinc-900 shadow-2xs' : 'text-zinc-500 hover:text-zinc-800'
                }`}>
                {item.label}
              </button>
            ))}
          </div>
          <label
            className="flex cursor-pointer items-center gap-1.5 text-xs text-zinc-600 select-none"
            title="Opt-in: attach People Hub names, roles, and titles to API prompts">
            <input
              type="checkbox"
              checked={includePeopleContext}
              onChange={(e) => setIncludePeopleContext(e.target.checked)}
              className="rounded border-zinc-300"
            />
            <span>Include People Hub</span>
          </label>
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-zinc-600 select-none">
            <input
              type="checkbox"
              checked={autoSendVoice}
              onChange={(e) => setAutoSendVoice(e.target.checked)}
              className="rounded border-zinc-300"
            />
            <span>Auto-send voice</span>
          </label>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              title="Configure Ollama / API URL, Model, or Self Name"
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50">
              <Settings className="h-3.5 w-3.5" />
              <span>Configure</span>
            </button>
          )}
          <button
            type="button"
            onClick={resetChat}
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50">
            <RotateCcw className="h-3.5 w-3.5" />
            <span>New Chat</span>
          </button>
        </div>
      </div>

      {/* Chat Messages */}
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto max-w-3xl space-y-4">
          {messages.length === 0 && (
            <div className="rounded-2xl border border-zinc-200 bg-white p-6 text-center">
              <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-blue-50 text-blue-600">
                <Bot className="h-5 w-5" />
              </div>
              <h2 className="text-sm font-semibold text-zinc-900">Click Speak to talk, or type a prompt about your meetings</h2>
              <p className="mt-1 text-xs text-zinc-500">
                Voice input is transcribed locally (SenseVoiceSmall INT8). Choose Ollama / LM Studio to keep prompts 100% offline, or use Claude Code / Antigravity / Codex / API keys.
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                {QUICK_PROMPTS.map((qp) => (
                  <button
                    key={qp}
                    type="button"
                    onClick={() => void sendToAgy(qp)}
                    className="cursor-pointer rounded-full border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs text-zinc-700 transition hover:border-blue-300 hover:bg-blue-50 hover:text-blue-800">
                    {qp}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((msg) => (
            <div key={msg.id} className={`flex gap-3 ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              {msg.role !== 'user' && (
                <div
                  className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${
                    msg.role === 'error' ? 'bg-rose-100 text-rose-600' : 'bg-slate-800 text-blue-400'
                  }`}>
                  <Bot className="h-4 w-4" />
                </div>
              )}
              <div
                className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                  msg.role === 'user'
                    ? 'whitespace-pre-wrap bg-zinc-900 text-white'
                    : msg.role === 'error'
                      ? 'whitespace-pre-wrap border border-rose-200 bg-rose-50 text-rose-800'
                      : 'border border-zinc-200 bg-white text-zinc-800 shadow-2xs'
                }`}>
                {msg.viaVoice && (
                  <div className="mb-1 inline-flex items-center gap-1 text-[10px] text-zinc-400">
                    <Mic className="h-2.5 w-2.5" />
                    <span>Voice</span>
                  </div>
                )}
                {msg.role === 'assistant' && (
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-blue-600">
                      {msg.engine ?? 'assistant'}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(msg.text)
                        setCopiedId(msg.id)
                        setTimeout(() => setCopiedId((cur) => (cur === msg.id ? null : cur)), 1500)
                      }}
                      title="Copy Markdown"
                      className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700">
                      {copiedId === msg.id ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                      <span>{copiedId === msg.id ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                )}
                {msg.role === 'assistant' ? (
                  <div className="space-y-2 break-words">
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      components={{
                        h1: ({ children }) => <h1 className="mt-3 mb-1.5 text-base font-bold text-zinc-900">{children}</h1>,
                        h2: ({ children }) => <h2 className="mt-3 mb-1.5 text-[15px] font-semibold text-zinc-900">{children}</h2>,
                        h3: ({ children }) => <h3 className="mt-2.5 mb-1 text-sm font-semibold text-zinc-900">{children}</h3>,
                        p: ({ children }) => <p className="leading-relaxed text-zinc-800">{children}</p>,
                        ul: ({ children }) => <ul className="list-disc space-y-1 pl-5 text-zinc-800">{children}</ul>,
                        ol: ({ children }) => <ol className="list-decimal space-y-1 pl-5 text-zinc-800">{children}</ol>,
                        li: ({ children }) => <li className="leading-relaxed">{children}</li>,
                        strong: ({ children }) => <strong className="font-semibold text-zinc-900">{children}</strong>,
                        blockquote: ({ children }) => (
                          <blockquote className="border-l-2 border-blue-400 bg-blue-50/40 py-1 pl-3 text-zinc-700">
                            {children}
                          </blockquote>
                        ),
                        hr: () => <hr className="my-2.5 border-zinc-200" />,
                        a: ({ href, children }) => (
                          <a
                            href={href}
                            target="_blank"
                            rel="noreferrer"
                            className="text-blue-600 underline decoration-blue-300 hover:text-blue-800">
                            {children}
                          </a>
                        ),
                        table: ({ children }) => (
                          <div className="my-2 overflow-x-auto rounded-lg border border-zinc-200">
                            <table className="w-full border-collapse text-left text-xs">{children}</table>
                          </div>
                        ),
                        thead: ({ children }) => <thead className="bg-zinc-50 text-zinc-700">{children}</thead>,
                        th: ({ children }) => <th className="border-b border-zinc-200 px-2.5 py-1.5 font-semibold">{children}</th>,
                        td: ({ children }) => <td className="border-b border-zinc-100 px-2.5 py-1.5 align-top">{children}</td>,
                        pre: ({ children }) => (
                          <pre className="my-2 overflow-x-auto rounded-lg bg-zinc-900 p-3 font-mono text-xs text-zinc-100">
                            {children}
                          </pre>
                        ),
                        code: ({ className, children }) => {
                          const isBlock = Boolean(className)
                          return isBlock ? (
                            <code className={className}>{children}</code>
                          ) : (
                            <code className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[12px] text-zinc-800">
                              {children}
                            </code>
                          )
                        },
                      }}>
                      {msg.text}
                    </ReactMarkdown>
                  </div>
                ) : (
                  <div>{msg.text}</div>
                )}
              </div>
              {msg.role === 'user' && (
                <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-zinc-200 text-zinc-700">
                  <User className="h-4 w-4" />
                </div>
              )}
            </div>
          ))}

          {transcribing && (
            <div className="flex items-center gap-2 text-xs text-blue-600">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Transcribing voice locally with SenseVoiceSmall INT8…</span>
            </div>
          )}

          {thinking && (
            <div className="flex items-center gap-2 text-xs text-zinc-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Running local task via {engine}…</span>
            </div>
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      {/* Input Bar */}
      <div className="border-t border-zinc-200 bg-white px-6 py-3.5">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void sendToAgy(input)
          }}
          className="mx-auto flex max-w-3xl items-center gap-2">
          <button
            type="button"
            onClick={() => void toggleRecording()}
            disabled={transcribing || thinking}
            title={recording ? 'Stop recording & transcribe' : 'Click to speak (Chinese + English)'}
            className={`inline-flex h-10 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl px-3.5 text-xs font-medium transition disabled:opacity-50 ${
              recording
                ? 'animate-pulse bg-rose-600 text-white hover:bg-rose-700'
                : 'border border-zinc-200 bg-zinc-50 text-zinc-700 hover:bg-zinc-100'
            }`}>
            {recording ? (
              <>
                <Square className="h-3.5 w-3.5 fill-current" />
                <span>Stop ({recordSec}s)</span>
              </>
            ) : (
              <>
                <Mic className="h-4 w-4 text-blue-600" />
                <span>Speak</span>
              </>
            )}
          </button>

          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={thinking || transcribing}
            placeholder="Type a prompt or click Speak to talk (offline SenseVoiceSmall)…"
            className="h-10 min-w-0 flex-1 rounded-xl border border-zinc-200 bg-zinc-50 px-3.5 text-sm focus:border-blue-400 focus:bg-white focus:outline-none"
          />

          <button
            type="submit"
            disabled={!input.trim() || thinking || transcribing}
            className="inline-flex h-10 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl bg-zinc-900 px-4 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-40">
            <Send className="h-3.5 w-3.5" />
            <span>Send</span>
          </button>
        </form>
      </div>
    </div>
  )
}
