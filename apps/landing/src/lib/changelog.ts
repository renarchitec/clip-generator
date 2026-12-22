export const CHANGELOG_CATEGORIES = [
  'New Features',
  'Improvements',
  'Fixes',
] as const

export type ChangelogCategory = (typeof CHANGELOG_CATEGORIES)[number]

export interface ChangelogBullet {
  en: string
  id?: string
}

export interface ChangelogGroup {
  category: ChangelogCategory
  items: ChangelogBullet[]
}

export interface ChangelogRelease {
  version: string
  tag: string
  date: string
  groups: ChangelogGroup[]
}

const RELEASE_HEADING_RE = /^## v(\d+\.\d+\.\d+) - (\d{4}-\d{2}-\d{2})$/
const RELEASE_TAG_RE = /^desktop-v(\d+\.\d+\.\d+)$/
const CATEGORY_HEADING_RE = /^### (.+)$/
const ID_COMMENT_RE = /^\s*<!--\s*id:\s*(.+?)\s*-->$/

const CATEGORY_SET = new Set<string>(CHANGELOG_CATEGORIES)

function isValidIsoDay(dateStr: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const parsed = new Date(Date.UTC(year, month - 1, day))
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  )
}

export function extractReleaseVersionFromTag(tag: string): string | null {
  return RELEASE_TAG_RE.exec(tag.trim())?.[1] ?? null
}

export function parseChangelog(markdown: string): ChangelogRelease[] {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')

  const releases: ChangelogRelease[] = []
  const seenVersions = new Set<string>()

  let currentRelease: ChangelogRelease | null = null
  let currentGroup: ChangelogGroup | null = null
  let seenCategories = new Set<ChangelogCategory>()
  let lastBullet: ChangelogBullet | null = null
  let inUnreleased = false

  for (let index = 0; index < lines.length; index += 1) {
    const lineNo = index + 1
    const rawLine = lines[index]
    const trimmed = rawLine.trim()

    if (!trimmed) continue

    if (!currentRelease && trimmed === '# Changelog') {
      continue
    }

    if (trimmed.startsWith('## ')) {
      if (trimmed === '## Unreleased') {
        currentRelease = null
        currentGroup = null
        lastBullet = null
        inUnreleased = true
        continue
      }
      inUnreleased = false
      const match = RELEASE_HEADING_RE.exec(trimmed)
      if (!match) {
        throw new Error(`Malformed release heading at line ${lineNo}: "${trimmed}"`)
      }

      const version = match[1]
      const date = match[2]
      if (!isValidIsoDay(date)) {
        throw new Error(`Invalid release date at line ${lineNo}: "${date}"`)
      }
      if (seenVersions.has(version)) {
        throw new Error(`Duplicate release version at line ${lineNo}: "v${version}"`)
      }
      seenVersions.add(version)

      currentRelease = {
        version,
        tag: `desktop-v${version}`,
        date,
        groups: [],
      }
      releases.push(currentRelease)
      currentGroup = null
      seenCategories = new Set<ChangelogCategory>()
      lastBullet = null
      continue
    }

    if (!currentRelease) {
      if (inUnreleased) continue
      throw new Error(`Unexpected content before first release heading at line ${lineNo}`)
    }

    if (trimmed.startsWith('### ')) {
      const catMatch = CATEGORY_HEADING_RE.exec(trimmed)
      const category = catMatch?.[1]?.trim() ?? ''
      if (!CATEGORY_SET.has(category)) {
        throw new Error(`Unsupported category heading at line ${lineNo}: "${trimmed}"`)
      }
      const typedCategory = category as ChangelogCategory
      if (seenCategories.has(typedCategory)) {
        throw new Error(`Duplicate category "${typedCategory}" in v${currentRelease.version} at line ${lineNo}`)
      }
      seenCategories.add(typedCategory)
      currentGroup = { category: typedCategory, items: [] }
      currentRelease.groups.push(currentGroup)
      lastBullet = null
      continue
    }

    if (rawLine.startsWith('- ')) {
      if (!currentGroup) {
        throw new Error(`Bullet outside category heading at line ${lineNo}`)
      }
      const text = rawLine.slice(2).trim()
      if (!text) {
        throw new Error(`Empty changelog bullet at line ${lineNo}`)
      }
      const bullet: ChangelogBullet = { en: text }
      currentGroup.items.push(bullet)
      lastBullet = bullet
      continue
    }

    const idMatch = ID_COMMENT_RE.exec(rawLine)
    if (idMatch) {
      if (!lastBullet) {
        throw new Error(`Indonesian translation comment without preceding bullet at line ${lineNo}`)
      }
      if (lastBullet.id !== undefined) {
        throw new Error(`Duplicate Indonesian translation comment at line ${lineNo}`)
      }
      const translated = idMatch[1].trim()
      if (!translated) {
        throw new Error(`Empty Indonesian translation comment at line ${lineNo}`)
      }
      lastBullet.id = translated
      continue
    }

    throw new Error(`Unrecognized changelog line at line ${lineNo}: "${trimmed}"`)
  }

  for (const release of releases) {
    release.groups = release.groups.filter((group) => group.items.length > 0)
  }

  return releases
}

export function findChangelogRelease(
  releases: readonly ChangelogRelease[],
  version: string,
): ChangelogRelease | undefined {
  return releases.find((entry) => entry.version === version)
}

export function formatEnglishReleaseNotes(release: ChangelogRelease): string {
  const nonEmptyGroups = release.groups.filter((group) => group.items.length > 0)
  if (nonEmptyGroups.length === 0) return ''

  const sections: string[] = ['## What changed']
  for (const group of nonEmptyGroups) {
    sections.push(`### ${group.category}\n\n${group.items.map((item) => `- ${item.en}`).join('\n')}`)
  }
  return sections.join('\n\n')
}

export function composeDesktopReleaseBody(
  notesMarkdown: string,
  installerInstructions: string,
): string {
  const trimmedNotes = notesMarkdown.trim()
  const trimmedInstructions = installerInstructions.trim()
  if (!trimmedNotes) return trimmedInstructions
  return `${trimmedNotes}\n\n${trimmedInstructions}`
}
