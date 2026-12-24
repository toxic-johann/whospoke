export type RoleKey = 'direct_report' | 'peer_leader' | 'product' | 'stakeholder' | 'personal' | 'self' | 'unknown'
export type CategoryKey = 'team_1on1' | 'peer_sync' | 'product_sync' | 'cross_team' | 'personal' | 'other'

export interface ParticipantChip {
  speakerId: number
  name: string
  isUnknown: boolean
  isIgnored?: boolean
  role: string
  durationSec: number
}

export interface MeetingSummary {
  folderName: string
  title: string
  date: string
  durationSec: number
  category: string
  categoryOverride?: string | null
  participants: ParticipantChip[]
  unknownCount: number
  snippet: string
  openFollowUps: number
  hasSummary: boolean
  audioPath?: string | null
}

export interface TurnItem {
  speakerId?: number | null
  name: string
  role: string
  start: number
  stop: number
  text: string
}

export interface FollowUp {
  id: string
  text: string
  owner: string
  done: boolean
}

export interface MeetingNotes {
  categoryOverride?: string | null
  summary: string
  followUps: FollowUp[]
  ignoredSpeakers?: number[]
}

export interface MeetingDetail {
  summaryInfo: MeetingSummary
  turns: TurnItem[]
  notes: MeetingNotes
}

export interface PersonMeetingRef {
  folderName: string
  title: string
  date: string
  category: string
  durationSec: number
  openFollowUps: FollowUp[]
  summary: string
}

export interface VoiceSampleInfo {
  source: string
  speakerIds: number[]
  chunks: number
  durationSec: number
  enrolledAt: string
}

export interface PersonProfile {
  name: string
  role: string
  title: string
  notes: string
  sampleCount: number
  totalVoiceSec: number
  voiceSamples: VoiceSampleInfo[]
  meetingCount: number
  lastMet: string
  openFollowUpsCount: number
  meetings: PersonMeetingRef[]
}

export interface SearchHit {
  folderName: string
  meetingTitle: string
  date: string
  category: string
  speakerName: string
  role: string
  start: number
  text: string
}

export const CATEGORY_META: Record<string, { label: string; color: string }> = {
  team_1on1: { label: 'Team 1-on-1', color: 'bg-blue-50 text-blue-700 border-blue-200' },
  product_sync: { label: 'Product Sync', color: 'bg-purple-50 text-purple-700 border-purple-200' },
  peer_sync: { label: 'Peer Sync', color: 'bg-amber-50 text-amber-700 border-amber-200' },
  cross_team: { label: 'Cross-team', color: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  personal: { label: 'Personal', color: 'bg-rose-50 text-rose-700 border-rose-200' },
  other: { label: 'Other', color: 'bg-zinc-100 text-zinc-600 border-zinc-200' },
}

export const ROLE_META: Record<string, { label: string; groupLabel: string; dot: string }> = {
  direct_report: { label: 'Direct Report', groupLabel: 'Direct Reports', dot: 'bg-blue-500' },
  product: { label: 'Product / PM', groupLabel: 'Product', dot: 'bg-purple-500' },
  peer_leader: { label: 'Peer Leader', groupLabel: 'Peer Leaders', dot: 'bg-amber-500' },
  stakeholder: { label: 'Stakeholder', groupLabel: 'Stakeholders', dot: 'bg-emerald-500' },
  personal: { label: 'Personal', groupLabel: 'Personal', dot: 'bg-rose-500' },
  self: { label: 'Self', groupLabel: 'Self', dot: 'bg-zinc-500' },
  unknown: { label: 'Unknown', groupLabel: 'Unknown', dot: 'bg-zinc-300' },
}

export const ROLE_ORDER = ['direct_report', 'product', 'peer_leader', 'stakeholder', 'personal', 'self']

export function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
}

export function fmtDuration(sec: number): string {
  const m = Math.round(sec / 60)
  if (m < 1) return `${Math.round(sec)}s`
  return `${m}m`
}
