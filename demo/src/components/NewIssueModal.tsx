/**
 * New issue modal (Linear-style compact) — optimistic create with a
 * client-generated id, closing and navigating before the server responds.
 * Selecting labels upgrades the submit to an atomic `figbird.transaction()`
 * across `issues` and `issueLabels`.
 */

import { Suspense, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-space-router'
import { useCurrentUserId } from '../currentUser'
import { nextClientId, q, useFigbird, useMutations, useQueries } from '../figbird'
import { Explain } from './Explain'

export function NewIssueModal({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return createPortal(
    <div className='modal-backdrop' onClick={onClose}>
      <div className='modal' onClick={e => e.stopPropagation()}>
        <Suspense fallback={<div className='modal-loading'>Loading…</div>}>
          <NewIssueForm onClose={onClose} />
        </Suspense>
      </div>
    </div>,
    document.body,
  )
}

function NewIssueForm({ onClose }: { onClose: () => void }) {
  const figbird = useFigbird()
  const m = useMutations()
  const navigate = useNavigate()
  const currentUserId = useCurrentUserId()
  const [teams, users, labels] = useQueries([q.teams, q.users, q.labels])
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [teamId, setTeamId] = useState(teams[0]?.id ?? 1)
  const [assigneeId, setAssigneeId] = useState(currentUserId)
  const [selectedLabelIds, setSelectedLabelIds] = useState<number[]>([])

  const toggleLabel = (labelId: number) => {
    setSelectedLabelIds(prev =>
      prev.includes(labelId) ? prev.filter(id => id !== labelId) : [...prev, labelId],
    )
  }

  const submit = () => {
    const trimmed = title.trim()
    if (trimmed.length === 0) return
    // The id contract: optimistic creates carry a client-generated id — the
    // issue's identity is real from the first frame, which lets this modal
    // create dependent junction rows and navigate to /issues/<id> before the ack.
    const id = nextClientId()
    const payload = {
      id,
      title: trimmed,
      description: description.trim(),
      status: 'open' as const,
      creatorId: currentUserId,
      assigneeId,
      teamId,
      priorityScore: 50,
      updatedAt: new Date().toISOString(),
      commentIds: [] as number[],
    }

    if (selectedLabelIds.length > 0) {
      // Atomic multi-service transaction: the issue and its label junction rows
      // project together in one frame and commit or roll back as one operation.
      void figbird
        .transaction(tx => {
          tx.m.issues.create(payload)
          for (const labelId of selectedLabelIds) {
            tx.m.issueLabels.create({ id: nextClientId(), issueId: id, labelId })
          }
        })
        .catch(() => {
          // Global `figbird.events` toast reports unawaited mutation rollbacks.
        })
    } else {
      void m.issues.create(payload).catch(() => {
        // Global `figbird.events` toast reports unawaited mutation rollbacks.
      })
    }

    onClose()
    navigate(`/issues/${id}`)
  }

  return (
    <form
      className='modal-form'
      onSubmit={e => {
        e.preventDefault()
        submit()
      }}
    >
      <header className='modal-head'>
        <span className='eyebrow'>New issue</span>
        <Explain
          label='Optimistic create & atomic transaction'
          query={`const id = nextClientId()

// With labels selected, commit both services atomically:
figbird.transaction(tx => {
  tx.m.issues.create({ id, title, … })
  for (const labelId of labelIds) {
    tx.m.issueLabels.create({ id: nextClientId(), issueId: id, labelId })
  }
})

// Navigating before the ack is safe because you own the id;
// failures roll back everywhere and surface via figbird.events.`}
        >
          The create lands in the cache — list, activity, detail — before the server responds, and a
          failure rolls it back everywhere at once (reported by the global{' '}
          <code>figbird.events</code> toast even after this modal unmounts). Selecting labels
          upgrades the submit to an atomic <code>figbird.transaction()</code> across{' '}
          <code>issues</code> and <code>issueLabels</code>, sharing the client-generated id so the
          issue and its labels appear together on the first frame. Try arming{' '}
          <strong>Fail next mutation</strong> to watch the rollback.
        </Explain>
        <span className='spacer' />
        <button type='button' className='link' onClick={onClose}>
          Close
        </button>
      </header>
      <input
        autoFocus
        className='modal-title-input'
        placeholder='Issue title'
        value={title}
        onChange={e => setTitle(e.target.value)}
      />
      <textarea
        className='modal-desc-input'
        rows={4}
        placeholder='Add a description…'
        value={description}
        onChange={e => setDescription(e.target.value)}
      />
      <div className='modal-labels'>
        {labels.map(label => {
          const active = selectedLabelIds.includes(label.id)
          return (
            <button
              key={label.id}
              type='button'
              className={`chip modal-label-chip${active ? ' active' : ''}`}
              onClick={() => toggleLabel(label.id)}
            >
              {label.name}
            </button>
          )
        })}
      </div>
      <div className='modal-row'>
        <select
          className='modal-select'
          value={teamId}
          onChange={e => setTeamId(Number(e.target.value))}
        >
          {teams.map(team => (
            <option key={team.id} value={team.id}>
              {team.name}
            </option>
          ))}
        </select>
        <select
          className='modal-select'
          value={assigneeId}
          onChange={e => setAssigneeId(Number(e.target.value))}
        >
          {users.map(user => (
            <option key={user.id} value={user.id}>
              {user.avatar} {user.name}
            </option>
          ))}
        </select>
        <span className='spacer' />
        <button type='submit' className='btn-primary' disabled={title.trim().length === 0}>
          {selectedLabelIds.length > 0
            ? `Create with ${selectedLabelIds.length} label${selectedLabelIds.length === 1 ? '' : 's'}`
            : 'Create issue'}
        </button>
      </div>
    </form>
  )
}
