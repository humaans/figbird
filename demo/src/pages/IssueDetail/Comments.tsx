/**
 * Threaded comments — local-exact realtime + multi-level nested relations.
 *
 * The comments query is deliberately unwindowed, so figbird classifies it
 * local-exact: new comments, replies, and reactions (yours or a teammate's)
 * merge straight from the socket event, no refetch. Reactions nest
 * `.related('user')`: a lookup by id, seeded from the user rows already in the
 * cache, so it renders without waiting on a request.
 */

import { useMemo, useState } from 'react'
import { useCurrentUserId } from '../../currentUser'
import {
  nextClientId,
  q,
  useAction,
  useMutations,
  useQuery,
  useQueryResult,
  type Comment,
  type Reaction,
  type User,
} from '../../figbird'
import { Explain } from '../../components/Explain'
import { StatusDot } from '../../components/ui'
import { issueCommentsQuery } from './queries'

const QUICK_EMOJIS = ['👍', '🚀', '🔥', '👀'] as const

type ReactionWithUser = Reaction & {
  user: User | null
}

type CommentWithRelations = Comment & {
  author: User | null
  reactions: ReactionWithUser[]
}

interface CommentThread {
  root: CommentWithRelations
  replies: CommentWithRelations[]
}

interface ReactionGroup {
  emoji: string
  count: number
  names: string[]
  myReactionId: number | null
}

export function CommentsPanel({ issueId }: { issueId: number }) {
  const { data: comments, isFetching } = useQueryResult(issueCommentsQuery({ id: issueId }))
  const users = useQuery(q.users)
  const currentUserId = useCurrentUserId()
  const currentUser = users.find(u => u.id === currentUserId)
  const [replyTo, setReplyTo] = useState<number | null>(null)

  const threads = useMemo(() => buildThreads(comments), [comments])

  return (
    <section className='comments'>
      <header className='section-head sub'>
        <span className='eyebrow'>Comments</span>
        <span className='count'>{comments.length}</span>
        <StatusDot active={isFetching} />
        <Explain
          label='Prepared, live nested thread'
          query={`defineQuery(({ id }: { id: number }) =>
  q.comments
    .where({ issueId: id })
    .related('author')
    .related('reactions', r => r.related('user')))

// fired by the route, in parallel with
// this screen's lazy chunk:
prepare(issueCommentsQuery({ id }))`}
        >
          The route warmed this exact query before the screen's code even downloaded, so the thread
          usually renders without a fallback. It's deliberately unwindowed — figbird classifies it{' '}
          <em>local-exact</em>, so new comments, replies, and reactions merge straight from the
          socket event with no refetch. Reactions nest <code>.related('user')</code> to show real
          names from the preloaded users cache at zero network cost.
        </Explain>
      </header>
      {threads.length === 0 ? (
        <p className='empty-line' style={{ padding: 0 }}>
          No comments yet.
        </p>
      ) : (
        <ul className='comment-list'>
          {threads.map(thread => (
            <li key={thread.root.id} className='comment-thread'>
              <CommentCard comment={thread.root} currentUserId={currentUserId} />
              {thread.replies.length > 0 ? (
                <ul className='comment-replies'>
                  {thread.replies.map(reply => (
                    <li key={reply.id}>
                      <CommentCard comment={reply} currentUserId={currentUserId} />
                    </li>
                  ))}
                </ul>
              ) : null}
              {replyTo === thread.root.id ? (
                <div className='comment-replies'>
                  <CommentComposer
                    issueId={issueId}
                    parentId={thread.root.id}
                    authorId={currentUserId}
                    placeholder={`Reply as ${currentUser?.name ?? 'you'}…`}
                    autoFocus
                    onDone={() => setReplyTo(null)}
                  />
                </div>
              ) : (
                <button className='link reply-btn' onClick={() => setReplyTo(thread.root.id)}>
                  Reply
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <CommentComposer
        issueId={issueId}
        parentId={null}
        authorId={currentUserId}
        placeholder={`Comment as ${currentUser?.name ?? 'you'}…`}
      />
    </section>
  )
}

function CommentCard({
  comment,
  currentUserId,
}: {
  comment: CommentWithRelations
  currentUserId: number
}) {
  const m = useMutations()

  const toggleReaction = (emoji: string, myReactionId: number | null) => {
    const write =
      myReactionId != null
        ? m.reactions.remove(myReactionId)
        : m.reactions.create({
            id: nextClientId(),
            commentId: comment.id,
            userId: currentUserId,
            emoji,
            createdAt: new Date().toISOString(),
          })
    void write.catch(() => {})
  }

  const groups = useMemo(
    () => groupReactions(comment.reactions, currentUserId),
    [comment.reactions, currentUserId],
  )
  const existingEmojis = new Set(groups.map(g => g.emoji))
  const addableEmojis = QUICK_EMOJIS.filter(emoji => !existingEmojis.has(emoji))

  return (
    <div className='comment'>
      <span className='comment-avatar'>{comment.author?.avatar ?? '○'}</span>
      <div className='comment-body-wrap'>
        <div className='comment-author'>{comment.author?.name ?? 'unknown'}</div>
        <div className='comment-body'>{comment.body}</div>
        <div className='reactions'>
          {groups.map(group => (
            <button
              key={group.emoji}
              type='button'
              className={`reaction${group.myReactionId != null ? ' mine' : ''}`}
              title={`${group.names.join(', ')} — click to ${group.myReactionId != null ? 'remove' : 'add'}`}
              onClick={() => toggleReaction(group.emoji, group.myReactionId)}
            >
              <span>{group.emoji}</span>
              {group.count > 1 ? <span className='reaction-count'>{group.count}</span> : null}
            </button>
          ))}
          {addableEmojis.length > 0 ? (
            <span className='reaction-quick'>
              {addableEmojis.map(emoji => (
                <button
                  key={emoji}
                  type='button'
                  className='reaction reaction-add'
                  title={`React with ${emoji}`}
                  onClick={() => toggleReaction(emoji, null)}
                >
                  {emoji}
                </button>
              ))}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/**
 * Comment composer. Creates are optimistic by default, and optimistic creates
 * carry a client-generated id — the comment's identity is real from the first
 * frame, so the server's realtime echo dedupes by id instead of duplicating.
 */
function CommentComposer({
  issueId,
  parentId,
  authorId,
  placeholder,
  autoFocus = false,
  onDone,
}: {
  issueId: number
  parentId: number | null
  authorId: number
  placeholder: string
  autoFocus?: boolean
  onDone?: () => void
}) {
  const m = useMutations()
  const [body, setBody] = useState('')

  const post = useAction('comment', (text: string) =>
    m.comments.create({
      id: nextClientId(),
      issueId,
      authorId,
      parentId,
      body: text,
      createdAt: new Date().toISOString(),
    }),
  )

  const submit = () => {
    const text = body.trim()
    if (text.length === 0) return
    setBody('')
    onDone?.()
    void post.run(text)
  }

  return (
    <form
      className='composer'
      onSubmit={e => {
        e.preventDefault()
        submit()
      }}
    >
      <textarea
        rows={2}
        autoFocus={autoFocus}
        value={body}
        onChange={e => setBody(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit()
          if (e.key === 'Escape') onDone?.()
        }}
        placeholder={placeholder}
        className='composer-input'
      />
      <div className='editor-actions'>
        <button type='submit' className='link' disabled={post.pending || body.trim().length === 0}>
          {parentId == null ? 'Comment' : 'Reply'}
        </button>
        {onDone ? (
          <button type='button' className='link' onClick={onDone}>
            Cancel
          </button>
        ) : null}
        {post.error ? <span className='inline-error'>{post.error.message}</span> : null}
      </div>
    </form>
  )
}

function compareComments(a: CommentWithRelations, b: CommentWithRelations): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id - b.id
}

function buildThreads(comments: readonly CommentWithRelations[]): CommentThread[] {
  const repliesByParent = new Map<number, CommentWithRelations[]>()
  for (const comment of comments) {
    if (comment.parentId == null) continue
    const list = repliesByParent.get(comment.parentId) ?? []
    list.push(comment)
    repliesByParent.set(comment.parentId, list)
  }
  for (const list of repliesByParent.values()) {
    list.sort(compareComments)
  }
  return comments
    .filter(comment => comment.parentId == null)
    .sort(compareComments)
    .map(root => ({ root, replies: repliesByParent.get(root.id) ?? [] }))
}

function groupReactions(
  reactions: readonly ReactionWithUser[],
  currentUserId: number,
): ReactionGroup[] {
  const byEmoji = new Map<string, ReactionGroup>()
  for (const reaction of reactions) {
    let group = byEmoji.get(reaction.emoji)
    if (!group) {
      group = { emoji: reaction.emoji, count: 0, names: [], myReactionId: null }
      byEmoji.set(reaction.emoji, group)
    }
    group.count++
    const name = reaction.user?.name ?? `user ${reaction.userId}`
    if (!group.names.includes(name)) group.names.push(name)
    if (reaction.userId === currentUserId) group.myReactionId = reaction.id
  }
  return [...byEmoji.values()]
}
