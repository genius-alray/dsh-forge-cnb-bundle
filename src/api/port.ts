/**
 * The CNB transport port: the provider's only external seam.
 *
 * Every method names the repository it acts on, takes an `AbortSignal`, and returns decoded JSON as
 * `src/api/types.ts` declares it. There is deliberately no generic `request`: a later ticket that needs
 * a new CNB capability adds a typed method here instead of reaching around the transport.
 *
 * Errors are thrown as {@link CnbApiError} from `failure.ts`; the provider is the only place that turns
 * one into a `ForgeFailure` because read and write paths use different contract vocabularies.
 */

import type {
  CnbAccessLevel,
  CnbBranch,
  CnbBranchQuery,
  CnbCommit,
  CnbCommitStatus,
  CnbCompare,
  CnbConversationComment,
  CnbFileContent,
  CnbGitHead,
  CnbMember,
  CnbMemberAccessLevel,
  CnbMemberQuery,
  CnbMergeRequest,
  CnbMergeResult,
  CnbPage,
  CnbPageQuery,
  CnbPull,
  CnbPullCommitStatuses,
  CnbPullFile,
  CnbPullListQuery,
  CnbPullPatch,
  CnbPullSettings,
  CnbPullSummary,
  CnbRepository,
  CnbReview,
  CnbReviewComment,
  CnbReviewSubmission,
  CnbUser,
} from './types.js'

/**
 * One repository addressed the way CNB routes do: the full path, `owner/repo` or
 * `group/sub/repo`.
 */
export type CnbRepoSlug = string

/** The transport the provider depends on. Implemented by `http.ts` and by the fake in `test/support`. */
export interface CnbApi {
  /** `GET /user`: the signed-in account. */
  user(signal: AbortSignal): Promise<CnbUser>

  /** `GET /{repo}`: repository metadata and the signed-in user's access level. */
  repository(slug: CnbRepoSlug, signal: AbortSignal): Promise<CnbRepository>

  /** `GET /{repo}/-/settings/pull-request`: which merge methods the repository allows. */
  pullSettings(slug: CnbRepoSlug, signal: AbortSignal): Promise<CnbPullSettings>

  /** `GET /{repo}/-/pulls`: every requested page of merge requests in the query's state and filters. */
  listPulls(
    slug: CnbRepoSlug,
    query: CnbPullListQuery & CnbPageQuery,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbPullSummary>>

  /**
   * `GET /{repo}/-/pull-in-batch?n=…`: the merge requests CNB found for the requested numbers.
   *
   * The endpoint silently drops numbers it does not find, so callers must re-key by `number` and never
   * by position.
   */
  pullsInBatch(slug: CnbRepoSlug, numbers: readonly number[], signal: AbortSignal): Promise<readonly CnbPullSummary[]>

  /** `GET /{repo}/-/pulls/{number}`: the full merge request. */
  pull(slug: CnbRepoSlug, number: number, signal: AbortSignal): Promise<CnbPull>

  /** `GET /{repo}/-/pulls/{number}/files`: changed files with bare hunks and basename-only filenames. */
  pullFiles(slug: CnbRepoSlug, number: number, signal: AbortSignal): Promise<readonly CnbPullFile[]>

  /** `GET /{repo}/-/pulls/{number}/commits`: merge request commits, oldest first as CNB orders them. */
  pullCommits(
    slug: CnbRepoSlug,
    number: number,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbCommit>>

  /** `GET /{repo}/-/git/compare/{base}...{head}`: merge-base-to-head comparison with full paths. */
  compare(slug: CnbRepoSlug, base: string, head: string, signal: AbortSignal): Promise<CnbCompare>

  /** `GET /{repo}/-/pulls/{number}/commit-statuses`, which reports an object with a `statuses` array. */
  pullCommitStatuses(slug: CnbRepoSlug, number: number, signal: AbortSignal): Promise<CnbPullCommitStatuses>

  /** `GET /{repo}/-/git/commit-statuses/{commitish}`, which reports a bare array. */
  commitStatuses(
    slug: CnbRepoSlug,
    commitish: string,
    signal: AbortSignal,
  ): Promise<readonly CnbCommitStatus[]>

  /** `GET /{repo}/-/git/contents/{path}?ref={commit}`: CNB's entry type plus the base64-decoded text. */
  contents(slug: CnbRepoSlug, path: string, ref: string, signal: AbortSignal): Promise<CnbFileContent>

  /** `GET /{repo}/-/pulls/{number}/comments`: conversation comments. */
  conversationComments(
    slug: CnbRepoSlug,
    number: number,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbConversationComment>>

  /** `POST /{repo}/-/pulls/{number}/comments`: add a conversation comment. */
  createConversationComment(
    slug: CnbRepoSlug,
    number: number,
    body: string,
    signal: AbortSignal,
  ): Promise<CnbConversationComment>

  /** `GET /{repo}/-/pulls/{number}/reviews`: published reviews. */
  reviews(
    slug: CnbRepoSlug,
    number: number,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbReview>>

  /** `POST /{repo}/-/pulls/{number}/reviews`: publish one review with optional inline comments. */
  submitReview(
    slug: CnbRepoSlug,
    number: number,
    submission: CnbReviewSubmission,
    signal: AbortSignal,
  ): Promise<CnbReview>

  /** `GET /{repo}/-/pulls/{number}/reviews/{reviewId}/comments`: roots and replies of one review. */
  reviewComments(
    slug: CnbRepoSlug,
    number: number,
    reviewId: string,
    query: CnbPageQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbReviewComment>>

  /** `POST /{repo}/-/pulls/{number}/reviews/{reviewId}/replies`: reply to a review comment. */
  replyToReviewComment(
    slug: CnbRepoSlug,
    number: number,
    reviewId: string,
    body: string,
    replyToCommentId: string,
    signal: AbortSignal,
  ): Promise<CnbReviewComment>

  /** `PATCH /{repo}/-/pulls/{number}/reviews/{reviewId}/comments/{commentId}`: edit a review comment. */
  editReviewComment(
    slug: CnbRepoSlug,
    number: number,
    reviewId: string,
    commentId: string,
    body: string,
    signal: AbortSignal,
  ): Promise<CnbReviewComment>

  /** `PATCH /{repo}/-/pulls/{number}/reviews/{reviewId}`: edit a review's body. */
  editReviewBody(
    slug: CnbRepoSlug,
    number: number,
    reviewId: string,
    body: string,
    signal: AbortSignal,
  ): Promise<CnbReview>

  /** `PUT /{repo}/-/pulls/{number}/merge`: merge with the required style and title. */
  mergePull(
    slug: CnbRepoSlug,
    number: number,
    request: CnbMergeRequest,
    signal: AbortSignal,
  ): Promise<CnbMergeResult>

  /** `PATCH /{repo}/-/pulls/{number}`: close or reopen a merge request. */
  patchPull(slug: CnbRepoSlug, number: number, patch: CnbPullPatch, signal: AbortSignal): Promise<CnbPull>

  /** `POST /{repo}/-/pulls/{number}/reviewers`: ask reviewers. CNB silently ignores unknown logins. */
  addReviewers(
    slug: CnbRepoSlug,
    number: number,
    reviewers: readonly string[],
    signal: AbortSignal,
  ): Promise<CnbPull>

  /** `DELETE /{repo}/-/pulls/{number}/reviewers`: withdraw review requests. */
  removeReviewers(
    slug: CnbRepoSlug,
    number: number,
    reviewers: readonly string[],
    signal: AbortSignal,
  ): Promise<CnbPull>

  /** `GET /{repo}/-/members`: repository members, used for reviewer candidates. */
  listMembers(
    slug: CnbRepoSlug,
    query: CnbMemberQuery | undefined,
    signal: AbortSignal,
  ): Promise<CnbPage<CnbMember>>

  /** `GET /{repo}/-/members/access-level`: the signed-in user's privilege on the repository. */
  accessLevel(slug: CnbRepoSlug, signal: AbortSignal): Promise<CnbAccessLevel>

  /** `GET /{repo}/-/members/{username}/access-level`: every path and level that grants this user access. */
  memberAccessLevel(
    slug: CnbRepoSlug,
    username: string,
    signal: AbortSignal,
  ): Promise<readonly CnbMemberAccessLevel[]>

  /** `GET /{repo}/-/git/head`: the default branch. */
  gitHead(slug: CnbRepoSlug, signal: AbortSignal): Promise<CnbGitHead>

  /** `GET /{repo}/-/git/branches`: branches with their head commits. */
  branches(slug: CnbRepoSlug, query: CnbBranchQuery | undefined, signal: AbortSignal): Promise<CnbPage<CnbBranch>>
}
