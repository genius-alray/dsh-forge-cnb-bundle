/**
 * CNB identity mapping: Git remotes and change-request web URLs to `ForgeRepository`/`ChangeRequestRef`,
 * and back.
 *
 * The host list is the provider's configured `hosts`; an address on any other host is not claimed. Hosts
 * compare without case, and the host stored in a repository is lowercased. Nested namespaces
 * (`group/sub/repo`) belong in `owner`; `name` is the last path segment.
 */

import type { ChangeRequestRef, ForgeRepository } from '@deepseek-ai/dsh-experimental-forge'

/** The forge family this provider stores in every repository it returns. */
export const FORGE = 'cnb'

function parseHttpUrl(raw: string): URL | undefined {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return undefined
  }
  // CNB has no SSH or Git-transport remote in the API; only clone/web URLs are claimed.
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
  return url
}

/** Compare both `host:port` and bare `hostname`, so a configured `cnb.cool` claims `https://cnb.cool:443`. */
function isServed(url: URL, hosts: readonly string[]): boolean {
  const host = url.host.toLowerCase()
  const hostname = url.hostname.toLowerCase()
  return hosts.some((candidate) => {
    const lower = candidate.trim().toLowerCase()
    return lower === host || lower === hostname
  })
}

/** Decode one path segment, treating malformed escaping as literal text rather than dropping the address. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** The repository path segments of a URL, with trailing slashes and a final `.git` removed. */
function repositorySegments(pathname: string): string[] {
  let path = pathname
  path = path.replace(/\/+$/, '')
  path = path.replace(/\.git$/i, '')
  path = path.replace(/^\/+/, '')
  if (path.length === 0) return []
  return path.split('/').map(decodeSegment).filter((segment) => segment.length > 0)
}

function repositoryOf(host: string, segments: readonly string[]): ForgeRepository | undefined {
  if (segments.length < 2) return undefined
  const name = segments[segments.length - 1]
  if (name === undefined) return undefined
  return {
    forge: FORGE,
    host: host.toLowerCase(),
    owner: segments.slice(0, -1).join('/'),
    name,
  }
}

/**
 * Map a Git remote URL to the CNB repository it names.
 *
 * Accepts `http(s)://host/owner/repo`, optional `.git`, optional trailing slash, and nested groups
 * (`owner/sub/repo`). Any other host, scheme, or a URL without both an owner and a name is not claimed.
 *
 * @param raw remote URL as Git reports it.
 * @param hosts hosts this provider serves, compared without case.
 * @returns the repository, or undefined when this provider does not serve the URL.
 */
export function repositoryFromRemote(raw: string, hosts: readonly string[]): ForgeRepository | undefined {
  const url = parseHttpUrl(raw)
  if (url === undefined || !isServed(url, hosts)) return undefined
  return repositoryOf(url.host, repositorySegments(url.pathname))
}

/** The web path of a change request, `{owner}/{name}/-/pulls/{number}`, from URL segments. */
function changeRequestSegments(pathname: string): { repository: readonly string[]; number: number } | undefined {
  const path = pathname.replace(/^\/+/, '').replace(/\/+$/, '')
  if (path.length === 0) return undefined
  const segments = path.split('/').map(decodeSegment)
  const pullsAt = segments.indexOf('pulls')
  // `{owner}/{name}/-/pulls/{number}`: `pulls` is at index at least 3, preceded by `-`.
  if (pullsAt < 3 || segments[pullsAt - 1] !== '-') return undefined
  const repository = segments.slice(0, pullsAt - 1)
  if (repository.length < 2) return undefined
  const numberText = segments[pullsAt + 1]
  if (numberText === undefined || !/^[1-9][0-9]*$/.test(numberText)) return undefined
  if (segments.length !== pullsAt + 2) return undefined
  return { repository, number: Number(numberText) }
}

/**
 * Map a CNB merge-request web URL to its reference.
 *
 * Only `https://host/{path}/-/pulls/{number}` on a served host is claimed; a foreign host, an issue URL,
 * a non-numeric number, or trailing path segments are not.
 *
 * @param raw web URL.
 * @param hosts hosts this provider serves, compared without case.
 * @returns the reference, or undefined when this provider does not serve that URL.
 */
export function changeRequestFromUrl(raw: string, hosts: readonly string[]): ChangeRequestRef | undefined {
  const url = parseHttpUrl(raw)
  if (url === undefined || !isServed(url, hosts)) return undefined
  const parsed = changeRequestSegments(url.pathname)
  if (parsed === undefined) return undefined
  const repository = repositoryOf(url.host, parsed.repository)
  if (repository === undefined) return undefined
  return { repository, number: parsed.number }
}

/** Encode one repository path segment while keeping the namespace separators. */
function encodePath(path: string): string {
  return path
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

/**
 * Build the canonical web URL of a merge request.
 *
 * @param ref change request of a cnb repository.
 * @returns `https://{host}/{owner}/{name}/-/pulls/{number}` with a lowercase host.
 */
export function changeRequestUrl(ref: ChangeRequestRef): string {
  const { host, owner, name } = ref.repository
  return `https://${host.toLowerCase()}/${encodePath(owner)}/${encodeURIComponent(name)}/-/pulls/${ref.number}`
}

/** The file's web page at one commit: `https://{host}/{owner}/{name}/-/blob/{commit}/{path}`. */
export function fileUrl(repository: ForgeRepository, commit: string, path: string): string {
  return `https://${repository.host.toLowerCase()}/${encodePath(repository.owner)}/${encodeURIComponent(repository.name)}/-/blob/${encodeURIComponent(commit)}/${encodePath(path)}`
}

/** `owner/repo` or `group/sub/repo`, the slug CNB routes use. */
export function repositorySlug(repository: ForgeRepository): string {
  return `${repository.owner}/${repository.name}`
}

/** Strip the `refs/heads/` prefix CNB puts on branch names. */
export function branchName(ref: string): string {
  return ref.replace(/^refs\/heads\//, '')
}
