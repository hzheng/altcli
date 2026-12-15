import { readFile } from 'node:fs/promises';
import type { CommitAssignment } from '../../../web/src/contracts/implementation.ts';
import { assertWorktreeInput, branchState, integrationNames, squashCandidate } from '../../../web/src/server/commit-handoff.ts';

const assignment: CommitAssignment = JSON.parse(await readFile(process.argv[2]!, 'utf8'));
if (assignment.initialWorktreeFingerprint && (assignment.identity.turn !== 1 || assignment.identity.action !== 'work')) {
  throw new Error('Only the first work assignment may include unfinished work.');
}
if (assignment.commitOnly && (assignment.identity.turn !== 1 || assignment.identity.action !== 'work' || !assignment.initialWorktreeFingerprint)) {
  throw new Error('Commit-only publication requires the first work assignment and captured input.');
}
if (typeof assignment.resultPath !== 'string' || !assignment.resultPath.startsWith('/') || assignment.resultPath === assignment.root || assignment.resultPath.startsWith(`${assignment.root}/`)) {
  throw new Error('The result path must be an absolute path outside the checkout.');
}
const beforeAmend = process.argv[3] === '--before-amend';
if (beforeAmend && !assignment.squashLast) throw new Error('This assignment does not authorize Squash.');
const state = beforeAmend ? await branchState(assignment.root)
  : await assertWorktreeInput(assignment.root, assignment.branch, assignment.identity.parent, assignment.initialWorktreeFingerprint);
if (assignment.squashLast) {
  const { identity, squashLast } = assignment;
  const policy = { integration: integrationNames(state.primary, []).includes(assignment.branch), taskBase: identity.base };
  if (squashLast.confirm !== true || identity.turn !== 1 || identity.action !== 'work' || assignment.frozenPlan || assignment.logPath ||
      state.branch !== assignment.branch || state.head !== identity.parent || identity.base !== squashLast.parent ||
      (await squashCandidate(assignment.root, state, policy))?.parent !== squashLast.parent)
    throw new Error('Squash requires the exact confirmed, unshared task tip and its original parent.');
}
console.log('Assignment branch, parent, result path and initial worktree verified.');
