import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LoLEsportsClient, normalizeScheduleEvent } from '../src/worlds-commentary/lolesports.mjs';
import { WorldsCommentaryService } from '../src/worlds-commentary/service.mjs';
import { WorldsCommentaryStore } from '../src/worlds-commentary/store.mjs';

const detail = (matchId = 'target', gameState = 'inProgress') => ({
  matchId, state: 'inProgress', blueCode: 'GEN', redCode: 'BLG',
  blueName: 'Gen.G', redName: 'Bilibili Gaming', bestOf: 5,
  scores: { blue: 0, red: 0 }, games: [{ id: `${matchId}-game`, number: 1, state: gameState }]
});
const frame = { rfc460Timestamp: '2026-11-15T11:00:00Z', gameState: 'in_game',
  blueTeam: { totalGold: 500, totalKills: 0, participants: [] },
  redTeam: { totalGold: 500, totalKills: 0, participants: [] } };
const windowData = { gameMetadata: {}, frames: [frame] };

function fixture(lolesports, mode = 'live', matchId = 'target') {
  const dir = mkdtempSync(join(tmpdir(), 'worlds-live-'));
  const store = new WorldsCommentaryStore(dir);
  store.upsertSession('12345', { active: true, mode, matchId,
    currentGameId: mode === 'live' ? `${matchId}-game` : '',
    blueCode: 'GEN', redCode: 'BLG', tracker: { gameId: `${matchId}-game`, gameStartMs: Date.parse(frame.rfc460Timestamp) } });
  const service = new WorldsCommentaryService({ store, lolesports });
  const spoken = [];
  service.emitCommentary = async (_session, _snapshot, events) => { spoken.push(events[0].kind); };
  return { store, service, spoken, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('LoLEsportsClient attaches HTTP status to failures', async () => {
  const client = new LoLEsportsClient({ fetchImpl: async () => ({ ok: false, status: 400 }) });
  await assert.rejects(client.getWindow('g1'), error => error.status === 400);
});

test('event details without event.state infer progress and completion', () => {
  const raw = gameState => ({ match: { id: 'm1', strategy: { count: 5 },
    teams: [{ code: 'GEN', result: { gameWins: 0 } }, { code: 'BLG', result: { gameWins: 0 } }],
    games: [{ id: 'g1', number: 1, state: gameState }] } });
  assert.equal(normalizeScheduleEvent(raw('inProgress')).state, 'inProgress');
  assert.equal(normalizeScheduleEvent(raw('completed')).state, 'completed');
  assert.equal(normalizeScheduleEvent(raw('unstarted')).state, 'unstarted');
  const betweenGames = raw('completed');
  betweenGames.match.games.push({ id: 'g2', number: 2, state: 'unstarted' });
  assert.equal(normalizeScheduleEvent(betweenGames).state, 'inProgress');
  betweenGames.state = 'unstarted';
  assert.equal(normalizeScheduleEvent(betweenGames).state, 'unstarted', 'explicit event state takes precedence');
  const won = raw('inProgress');
  won.match.teams[0].result.gameWins = 3;
  assert.equal(normalizeScheduleEvent(won).state, 'completed');
});

for (const failure of ['http400', 'empty']) {
  test(`live feed ${failure} cursor falls back to default and speaks`, async () => {
    const calls = [];
    const lolesports = {
      getEventDetails: async () => detail(),
      getWindow: async (_id, options = {}) => {
        calls.push(options.startingTime || 'default');
        if (options.startingTime) {
          if (failure === 'empty') return { frames: [] };
          throw Object.assign(new Error('HTTP 400'), { status: 400 });
        }
        return windowData;
      }
    };
    const f = fixture(lolesports);
    try {
      await f.service.pollLiveSession(f.store.getSession('12345'), f.store.getSettings());
      const cursor = calls.find(x => x !== 'default');
      assert.ok(cursor);
      assert.ok(Date.now() - Date.parse(cursor) >= 60_000, 'primary cursor should lag current time by at least 60 seconds');
      assert.ok(calls.includes('default'));
      assert.ok(f.spoken.includes('game_start'));
      assert.equal(f.store.getSession('12345').lastFrameTime, frame.rfc460Timestamp);
    } finally { f.cleanup(); }
  });
}

test('live feed HTTP 500 remains a visible polling error', async () => {
  const lolesports = { getEventDetails: async () => detail(),
    getWindow: async (_id, options = {}) => {
      if (options.startingTime) throw Object.assign(new Error('HTTP 500'), { status: 500 });
      return windowData;
    } };
  const f = fixture(lolesports);
  try {
    await assert.rejects(f.service.pollLiveSession(f.store.getSession('12345'), f.store.getSettings()), /HTTP 500/);
  } finally { f.cleanup(); }
});

test('waiting enters live from event detail when getLive is empty', async () => {
  const lolesports = { getLiveMatches: async () => [],
    getEventDetails: async () => ({ ...detail(), state: 'unstarted' }),
    getWindow: async () => windowData };
  const f = fixture(lolesports, 'waiting');
  try {
    await f.service.pollWaitingSession(f.store.getSession('12345'), f.store.getSettings());
    assert.equal(f.store.getSession('12345').mode, 'live');
    assert.deepEqual(f.spoken, ['match_live']);
  } finally { f.cleanup(); }
});

test('waiting for a chosen match ignores a different live Worlds match', async () => {
  const lolesports = { getLiveMatches: async () => [{ ...detail('other'), leagueSlug: 'worlds' }],
    getEventDetails: async () => ({ ...detail('target', 'unstarted'), state: 'unstarted' }),
    getWindow: async () => windowData };
  const f = fixture(lolesports, 'waiting');
  try {
    await f.service.pollWaitingSession(f.store.getSession('12345'), f.store.getSettings());
    assert.equal(f.store.getSession('12345').mode, 'waiting');
    assert.deepEqual(f.spoken, []);
  } finally { f.cleanup(); }
});
