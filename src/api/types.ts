/**
 * Raw CNB OpenAPI JSON shapes, snake_case as the REST API sends them.
 *
 * These are deliberately not contract types: mapping to
 * `@deepseek-ai/dsh-experimental-forge` belongs to the provider modules. Only the fields the provider
 * reads are declared, so an added field never tempts a mapper to depend on it before it is recorded in
 * a fixture.
 *
 * Verified against the live API on 2026-12-12. The recorded request/response pairs are the committed
 * fixtures under `test/fixtures/`, and they are the record of which field decisions depend on them.
 */

/** Any error body CNB returns; the API always uses this shape. */
export interface CnbErrorBody {
  readonly errcode?: number
  readonly errmsg?: string
  readonly errparam?: string
}

/** One CNB account, as `/user`, a member list, or a comment author reports it. */
export interface CnbUser {
  readonly id?: string
  /** The login. `/user` reports the signed-in account here. */
  readonly username?: string
  readonly nickname?: string
  readonly avatar?: string
  readonly type?: number
  readonly verified?: number
  readonly created_at?: string
  readonly freeze?: boolean
  readonly locked?: boolean
  readonly email?: string
  readonly bio?: string
}

/** An account attached to a merge request, review, or comment. */
export interface CnbActor {
  readonly username?: string
  readonly nickname?: string
  readonly email?: string
  readonly is_npc?: boolean
  readonly avatar?: string
}

/** A repository scope embedded in a branch reference. */
export interface CnbRepoScope {
  readonly id?: string
  readonly name?: string
  /** Full repository path, `owner/repo` or `group/sub/repo`. */
  readonly path?: string
  readonly web_url?: string
}

/** `GET /{repo}`. */
export interface CnbRepository {
  readonly id?: string
  readonly name?: string
  /** Full repository path, `owner/repo` or `group/sub/repo`. */
  readonly path?: string
  readonly web_url?: string
  readonly description?: string
  /** `Owner`, `Master`, `Developer`, `Reporter`, or `Guest`. */
  readonly access?: string
  readonly open_pull_request_count?: number
  readonly created_at?: string
  readonly updated_at?: string
  readonly last_updated_at?: string
}

/** `GET /{repo}/-/settings/pull-request`; the merge methods the repository allows. */
export interface CnbPullSettings {
  readonly allow_merge_commit_merge?: boolean
  readonly allow_squash_merge?: boolean
  readonly allow_rebase_merge?: boolean
  readonly merge_commit_message_style?: string
  readonly squash_commit_message_style?: string
  readonly master_auto_as_reviewer?: boolean
}

/** The lifecycle values CNB actually sends. A merged request stays `closed` with `is_merged: true`. */
export type CnbPullState = 'open' | 'closed'

/** `mergeable_state` as observed live; `merging` and `no-merge-base` are documented but unreached. */
export type CnbMergeableState = 'checking' | 'mergeable' | 'merging' | 'merged' | 'conflict' | 'no-merge-base'

/** A repository label as the pull object reports it. */
export interface CnbLabel {
  readonly name?: string
  readonly color?: string
}

/** One branch side of a merge request. `ref` carries the `refs/heads/` prefix. */
export interface CnbPullBranch {
  readonly ref: string
  readonly sha: string
  readonly repo?: CnbRepoScope
}

/** A reviewer attached to a merge request and the state of their review. */
export interface CnbReviewer {
  readonly username?: string
  readonly nickname?: string
  readonly avatar?: string
  readonly is_npc?: boolean
  /** `pending`, `commented`, `approved`, `changes_requested`, or `dismissed`. */
  readonly review_state?: string
}

/**
 * One merge request as the list, batch, and single endpoints report it.
 *
 * The three endpoints differ: single and list items carry `is_merged` and `updated_at`, batch items
 * carry neither; only the single endpoint always carries `merged_by`, `statuses`, and `is_force_merged`.
 * Fields are therefore optional where the batch endpoint omits them.
 */
export interface CnbPullSummary {
  /** JSON string in every recorded response, for example `"1"`. */
  readonly number: string
  readonly state: CnbPullState
  readonly mergeable_state?: CnbMergeableState | string
  readonly title: string
  readonly body?: string
  readonly author?: CnbActor
  readonly assignees?: readonly CnbActor[]
  readonly reviewers?: readonly CnbReviewer[]
  readonly labels?: readonly CnbLabel[]
  readonly created_at?: string
  readonly updated_at?: string
  readonly last_acted_at?: string
  readonly closed_at?: string
  /** `""` and `"unblocked"` mean not blocked; `"code_conflict"` is a real blocker. */
  readonly blocked_on?: string
  readonly ban?: boolean
  readonly base: CnbPullBranch
  readonly head: CnbPullBranch
  readonly repo?: CnbRepoScope
  readonly is_wip?: boolean
  readonly is_merged?: boolean
}

/** `GET /{repo}/-/pulls/{number}`: the full merge request object. */
export interface CnbPull extends CnbPullSummary {
  readonly merged_by?: CnbActor
  readonly is_force_merged?: boolean
  readonly statuses?: Readonly<Record<string, unknown>>
}

/** Filters accepted by `GET /{repo}/-/pulls`; unsupported values are rejected by CNB itself. */
export interface CnbPullListQuery {
  /** `merged` is not a valid list filter (400); a merged request is `closed`. */
  readonly state?: 'open' | 'closed' | 'all'
  /** A real login; `me`/`@me` aliases do not exist. */
  readonly authors?: string
  /** A real login; no cross-repository "review requested from me" query exists. */
  readonly reviewers?: string
  readonly assignees?: string
  readonly labels?: string
  readonly baseRef?: string
  /** `created_at`, `-created_at`, or `-updated_at`. */
  readonly orderBy?: 'created_at' | '-created_at' | '-updated_at'
}

/** One changed file as `GET /{repo}/-/pulls/{number}/files` reports it. `filename` is a basename. */
export interface CnbPullFile {
  readonly sha?: string
  /** Basename only, and the *old* basename for a rename; never use it as the path. */
  readonly filename: string
  readonly status: 'add' | 'modify' | 'delete' | 'rename' | 'copy' | string
  readonly additions: number
  readonly deletions: number
  readonly blob_url?: string
  readonly raw_url?: string
  readonly contents_url?: string
  /** Bare hunks; the provider prepends the `diff --git` and `---`/`+++` headers. */
  readonly patch?: string
}

/** A commit object as the commits list and compare response report it. */
export interface CnbCommit {
  readonly sha: string
  readonly commit: {
    readonly author?: { readonly name?: string; readonly email?: string; readonly date?: string }
    readonly committer?: { readonly name?: string; readonly email?: string; readonly date?: string }
    readonly message?: string
    readonly tree?: { readonly sha?: string }
    readonly comment_count?: number
  }
  readonly author?: CnbActor
  readonly committer?: CnbActor
  readonly parents?: readonly { readonly sha: string }[]
}

/** One changed file in `GET /{repo}/-/git/compare/{base}...{head}`. `path` is the authoritative full path. */
export interface CnbCompareFile {
  readonly path: string
  readonly name?: string
  /** `100644` normally; `"0"` for a delete. */
  readonly mode?: string
  readonly status: 'add' | 'modify' | 'delete' | 'rename' | 'copy' | string
  readonly additions: number
  readonly deletions: number
  readonly patch?: string
  /** Full old path, present for `status: "rename"`. */
  readonly previous_filename?: string
}

/** `GET /{repo}/-/git/compare/{base}...{head}`; the diff is merge-base -> head. */
export interface CnbCompare {
  readonly base_commit?: CnbCommit
  /** The real merge base; `base_commit` echoes the argument. */
  readonly merge_base_commit?: CnbCommit
  readonly head_commit?: CnbCommit
  readonly commits?: readonly CnbCommit[]
  readonly total_commits?: number
  readonly files?: readonly CnbCompareFile[]
}

/** One status check item; the array form from `/git/commit-statuses/{commitish}` uses it. */
export interface CnbCommitStatus {
  readonly context: string
  /** `pending`, `success`, `failure`, `error`, or `skipped`. */
  readonly state: string
  readonly description?: string
  readonly target_url?: string
  readonly created_at?: string
  readonly updated_at?: string
}

/** `GET /{repo}/-/pulls/{number}/commit-statuses` reports an object, not an array. */
export interface CnbPullCommitStatuses {
  readonly state: string
  readonly statuses: readonly CnbCommitStatus[]
  /** The merge-preview commit; it is not the head commit. */
  readonly sha?: string
}

/** `GET /{repo}/-/git/contents/{path}?ref={commit}`. `content` is base64 when `encoding` says so. */
export interface CnbContent {
  readonly type: string
  readonly size?: number
  readonly path: string
  readonly name?: string
  readonly sha?: string
  readonly encoding?: string
  readonly content?: string
}

/**
 * The decoded file body the transport returns.
 *
 * `type` is CNB's own word (`blob` for a file, `dir` for a directory), kept so the provider can tell an empty
 * file from a directory: both arrive with an empty `text`, and only the type distinguishes them.
 */
export interface CnbFileContent {
  readonly type: string
  readonly text: string
}

/** One conversation comment, `GET`/`POST /{repo}/-/pulls/{number}/comments`. */
export interface CnbConversationComment {
  readonly id: string
  readonly body: string
  readonly author?: CnbActor
  readonly created_at?: string
  readonly updated_at?: string
}

/** One submitted review, `GET`/`POST /{repo}/-/pulls/{number}/reviews`. */
export interface CnbReview {
  readonly id: string
  /** `commented`, `approved`, `changes_requested`, or `dismissed`. */
  readonly state: string
  readonly body?: string
  readonly author?: CnbActor
  readonly created_at?: string
  readonly updated_at?: string
}

/** One entry of a review comment's recorded diff hunk. */
export interface CnbDiffHunk {
  readonly type: string
  readonly left_line_number: number
  readonly right_line_number: number
  readonly prefix: string
  readonly content: string
}

/** One review comment; roots and replies are returned in the same list. */
export interface CnbReviewComment {
  readonly id: string
  readonly review_id?: string
  readonly review_state?: string
  readonly author?: CnbActor
  readonly body: string
  readonly commit_hash?: string
  readonly path?: string
  /** `line`, `file`, or `reply`. */
  readonly subject_type?: string
  readonly start_side?: string
  readonly start_line?: number
  readonly end_side?: string
  readonly end_line?: number
  /** Empty for a reply; `null` in the degraded PATCH response. */
  readonly diff_hunk?: readonly CnbDiffHunk[] | null
  /** Empty or `"0"` for a root comment; the root comment's id for a reply. */
  readonly reply_to_comment_id?: string
  readonly created_at?: string
  readonly updated_at?: string
}

/** One inline comment of a review submission. */
export interface CnbReviewCommentSubmission {
  readonly body: string
  readonly path: string
  /** Required by the live API whenever `comments[]` is present. */
  readonly subject_type?: 'line' | 'file'
  readonly start_line?: number
  readonly end_line?: number
  readonly start_side?: 'left' | 'right'
  readonly end_side?: 'left' | 'right'
}

/** `POST /{repo}/-/pulls/{number}/reviews` body. `event` is required by the live API. */
export interface CnbReviewSubmission {
  readonly event: 'approve' | 'comment' | 'request_changes' | 'pending'
  readonly body?: string
  readonly comments?: readonly CnbReviewCommentSubmission[]
  /** Documented as a work-mode flag; live probing observed no effect. */
  readonly work_mode?: boolean
}

/** `PUT /{repo}/-/pulls/{number}/merge` body. CNB requires `merge_style` and `commit_title`. */
export interface CnbMergeRequest {
  readonly merge_style: 'merge' | 'squash' | 'rebase' | 'fast_forward'
  readonly commit_title: string
  readonly commit_message?: string
  /** Owner/admin escape hatch; not exercised against the live API. */
  readonly force?: boolean
}

/** `PUT /{repo}/-/pulls/{number}/merge` response. */
export interface CnbMergeResult {
  readonly merged: boolean
  readonly message?: string
  readonly sha?: string
}

/** `PATCH /{repo}/-/pulls/{number}` body; only `open` and `closed` are writable. */
export interface CnbPullPatch {
  readonly state?: 'open' | 'closed'
  readonly title?: string
  readonly body?: string
}

/** One repository member, `GET /{repo}/-/members`. */
export interface CnbMember {
  readonly id?: string
  readonly username?: string
  readonly nickname?: string
  readonly avatar?: string
  readonly type?: number
  readonly access_level?: string
}

/** `GET /{repo}/-/members/access-level`, the signed-in user's privilege on this repository. */
export interface CnbAccessLevel {
  readonly access_level?: string
  readonly read_privilege?: boolean
  readonly write_privilege?: boolean
  readonly inherit?: boolean
}

/** One entry of `GET /{repo}/-/members/{username}/access-level` (an array). */
export interface CnbMemberAccessLevel {
  readonly path: string
  readonly access_level: string
}

/** `GET /{repo}/-/git/head`; the only way to learn the default branch. */
export interface CnbGitHead {
  readonly name: string
  readonly protected?: boolean
}

/** One branch, `GET /{repo}/-/git/branches`. */
export interface CnbBranch {
  readonly name: string
  readonly commit: { readonly sha: string }
  readonly protected?: boolean
  readonly locked?: boolean
}

/** One page of a list endpoint, assembled from `x-cnb-page`, `x-cnb-page-size`, and `x-cnb-total`. */
export interface CnbPage<T> {
  readonly items: readonly T[]
  /** The last page that was read. */
  readonly page: number
  /** The effective page size, clamped by CNB to 100. */
  readonly pageSize: number
  /** `x-cnb-total` for the whole filtered set, or null when the endpoint sent no header. */
  readonly total: number | null
  /** Whether the host reports more entries than `items` holds, or the cursor stopped advancing. */
  readonly truncated: boolean
}

/** Paging inputs shared by every paginated port method. */
export interface CnbPageQuery {
  /** First page, 1-based. Defaults to 1. */
  readonly page?: number
  /** Requested page size; CNB silently clamps it to 100. Defaults to 100. */
  readonly pageSize?: number
  /** Most entries to collect across pages; omitted means every page. */
  readonly maxItems?: number
}

/** Filters accepted by `GET /{repo}/-/members`. */
export interface CnbMemberQuery extends CnbPageQuery {
  readonly search?: string
  readonly role?: string
}

/** Filters accepted by `GET /{repo}/-/git/branches`. */
export interface CnbBranchQuery extends CnbPageQuery {
  readonly search?: string
}
