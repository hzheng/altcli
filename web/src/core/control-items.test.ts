import { describe, expect, it } from 'vitest';
import type { ManualSession } from '../contracts/terminals';
import { controlItems, reviewOnNextAction, type ControlInput } from './control-items';

const base: ControlInput = { keyboard: null, manual: [], run: null, otherWorktrees: [], unknownRequest: false, transportHold: false,
  resetAgents: [], unknownAgents: [], unknownActivity: [], inputBlocks: [], agentReason: '', setupReason: '', stale: false, checking: false, inputEnabled: true };

describe('controlItems', () => {
  it('gives each notice a short label and separate guidance', () => {
    for (const status of ['running', 'waiting', 'paused']) {
      const { items } = controlItems({ ...base, run: { status }, unknownRequest: true, transportHold: true, stale: true, checking: true,
        inputEnabled: false, setupReason: 'Inspect the unfinished worktree operation.', keyboard: { kind: 'other-browser', label: 'Claude' }, manual: [{ live: false, runs: 1 }],
        otherWorktrees: ['/demo/other'], inputBlocks: [{ agentId: 'codex', label: 'Codex', reason: 'Copy mode' }], resetAgents: ['Claude'],
        unknownAgents: ['Codex'], unknownActivity: ['Claude'], agentReason: 'Recheck this agent.' });
      for (const item of items) {
        expect(item.short.trim()).not.toBe('');
        expect(item.short).not.toMatch(/[.!?]/);
        expect(item.short).not.toBe(item.text);
      }
    }
  });
  it('reports you with nothing to decide when nobody else holds the checkout', () => {
    expect(controlItems(base)).toEqual({ summary: 'you', attention: false, items: [] });
  });
  it('names only the action available for the current run', () => {
    const note = (step?: NonNullable<ControlInput['run']>['step']) =>
      controlItems({ ...base, run: { status: 'waiting', step } }).items[0]!.text;
    expect(note('review_plan')).toContain('Review the plan in Activity');
    expect(note('inspect_checkpoint')).toContain('checkpoint in Activity');
    expect(note('inspect_handoff')).toContain('handoff in Activity');
    expect(note('next_turn')).toContain('Next turn');
    for (const step of [undefined, 'review_plan', 'take_control'] as const) expect(note(step)).not.toContain('Next turn');
  });
  it('names the system as holder in every controller state; only waiting and paused need a decision', () => {
    expect(controlItems({ ...base, run: { status: 'running' } })).toMatchObject({ summary: 'system', attention: false });
    expect(controlItems({ ...base, run: { status: 'waiting' } })).toMatchObject({ summary: 'system · waiting for you', attention: true });
    expect(controlItems({ ...base, run: { status: 'paused' } })).toMatchObject({ summary: 'system · paused', attention: true });
  });
  it('puts server-wide keyboard and manual holds first and names their affected scope', () => {
    const held = controlItems({ ...base, run: { status: 'paused' }, keyboard: { kind: 'other-browser', label: 'another browser' },
      manual: [{ live: true, runs: 1 }, { live: false, runs: 2 }], otherWorktrees: ['/demo/other'] });
    expect(held.summary).toBe('system · manual input unresolved · 2 affected runs · typing in another browser');
    expect(held.items.map((item) => [item.id, item.scope])).toEqual([['keyboard', 'server'], ['manual', 'server'], ['scope', 'server'], ['workflow', 'checkout']]);
    expect(held.items.find((item) => item.id === 'scope')!.text).toContain('/demo/other');
    expect(held.items.find((item) => item.id === 'keyboard')).toMatchObject({ takeControl: false, text: expect.stringContaining('Every terminal can type at the same time') });
    // Taking control clears earlier manual input by accepting its possible effects, and says so.
    expect(held.items.find((item) => item.id === 'manual')).toMatchObject({ takeControl: true, text: expect.stringContaining('may have run commands') });
  });
  it('describes a worktree-scoped hold as the checkout\'s, including a run it reaches elsewhere', () => {
    const scoped = controlItems({ ...base, manual: [{ live: false, runs: 1, scope: '/demo/project' }], otherWorktrees: ['/demo/other'] });
    expect(scoped.items.map((item) => [item.id, item.scope])).toEqual([['manual', 'checkout'], ['scope', 'checkout']]);
    expect(scoped.items.find((item) => item.id === 'manual')!.text).toContain('lifts the checkout hold');
    const reach = scoped.items.find((item) => item.id === 'scope')!.text;
    expect(reach).toContain('/demo/other'); expect(reach).not.toContain('server-wide');
  });
  it('defers review only for stopped writers in a known checkout with no affected run or pending write', () => {
    const target = { agentId: 'codex', registrationId: 'reg' };
    const grant = { connectionId: 'connection', clientInstanceId: 'client', generation: 'grant', target, revision: 1, live: false, bytes: 3, inputMayHaveOccurred: true };
    const writer = { ...grant, identity: { paneId: '%0', panePid: '5', serverPid: '6', serverStarted: '7', socketPath: '/tmp/demo' }, sessionId: 'session', lastInputSeq: 1 };
    const scope = { root: '/repo', gitDir: '/repo/.git', indexPath: '/repo/.git/index' };
    const period: ManualSession = { ...grant, scope, writers: [writer], id: 'period', bootId: 'host', targets: [target], panes: [], runs: [],
      createdAt: '', updatedAt: '', reason: '', reconciliationRequired: true, recoveryRequired: true };
    expect(reviewOnNextAction(period)).toBe(true); // Pre-upgrade, still requires acknowledgement at the action.
    const frames = { admitted: 1, confirmed: 1, refused: 0, uncertain: 0, finalSeq: 1 };
    expect(reviewOnNextAction({ ...period, writers: [{ ...writer, frames }] })).toBe(true);
    expect(reviewOnNextAction({ ...period, scope: null })).toBe(false);
    expect(reviewOnNextAction({ ...period, runs: [{ id: 'run', commandId: 'turn', priorStatus: 'running' }] })).toBe(false);
    expect(reviewOnNextAction({ ...period, writers: [writer, { ...writer, live: true }] })).toBe(false);
    for (const uncertain of [0, 1]) expect(reviewOnNextAction({ ...period, writers: [writer,
      { ...writer, frames: { ...frames, admitted: 2, uncertain } }] })).toBe(false);
    const view = controlItems({ ...base, manual: [{ live: false, scope: scope.root, runs: 0 }], reviewOnAction: reviewOnNextAction(period) });
    expect(view).toMatchObject({ summary: 'you', attention: false, items: [{ id: 'manual', attention: false, takeControl: true }] });
    expect(period.reconciliationRequired).toBe(true);
  });
  it('keeps this browser\'s own keyboard informational', () => {
    const mine = controlItems({ ...base, keyboard: { kind: 'this-browser', label: 'Codex' }, manual: [{ live: true, runs: 0 }] });
    expect(mine).toMatchObject({ summary: 'you · typing in Codex (this browser)', attention: false });
    // Several writers may type at once: another browser's input is named, never described as a keyboard held elsewhere.
    expect(controlItems({ ...base, keyboard: { kind: 'other-browser', label: 'Codex, Claude (another browser/tab)' }, manual: [{ live: true, runs: 0 }] }).summary)
      .toBe('you · typing in Codex, Claude (another browser/tab)');
    expect(controlItems({ ...base, keyboard: { kind: 'unresolved', label: 'an unresolved manual-input record' }, manual: [{ live: false, runs: 0 }] }).summary).toBe('you · manual input unresolved');
  });
  it('lists blockers that no confirmation resolves without offering one', () => {
    const blocked = controlItems({ ...base, stale: true, inputEnabled: false, setupReason: 'Inspect the unfinished worktree operation.', inputBlocks: [{ agentId: 'codex', label: 'Codex', reason: 'Tmux copy mode.' }],
      unknownAgents: ['Claude'], agentReason: 'Recheck Codex before sending.' });
    expect(blocked.attention).toBe(false);
    expect(blocked.items.every((item) => !item.takeControl)).toBe(true);
    expect(blocked.items.map((item) => item.id)).toEqual(['stale', 'read-only', 'setup', 'input:codex', 'process', 'agent']);
  });
  it('marks recoverable checkout records as needing a decision', () => {
    const records = controlItems({ ...base, unknownRequest: true, transportHold: true, resetAgents: ['Codex'], unknownActivity: ['Claude'] });
    expect(records.attention).toBe(true);
    // Take control clears the uncertain request and delivery holds; identity and activity only need attention or an optional reset.
    expect(records.items.map((item) => [item.id, item.takeControl, item.attention])).toEqual([['request', true, true], ['delivery', true, true], ['identity', false, true], ['activity', false, false]]);
  });
  it('offers an unknown-activity reset without raising attention on its own', () => {
    expect(controlItems({ ...base, unknownActivity: ['Codex'] })).toMatchObject({ summary: 'you', attention: false, items: [{ id: 'activity', takeControl: false }] });
  });
});
