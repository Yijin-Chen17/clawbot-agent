import type { Task } from '../models/types.js';
import { normalizeScoreTo100 } from '../utils/priorityAlgorithm.js';
import {
  addDaysToDateKey,
  getAccountLocalDateKey,
  parseAccountDateOrIso,
} from '../utils/timezone.js';

const MINUTE = 60_000;
const BLOCK = 120;
const WIDTH = 32;

export interface Window {
  start: number;
  end: number;
  day: number;
}

export type OptimizerRejectReason =
  | 'hard_deadline_violation'
  | 'insufficient_capacity'
  | 'outside_work_window'
  | 'search_budget_exhausted';

export function deadlineMs(value?: string | null, timezone?: string): number {
  if (!value) return Infinity;
  if (timezone) {
    const parsed = parseAccountDateOrIso(value, timezone);
    return parsed && Number.isFinite(parsed.getTime()) ? parsed.getTime() : Infinity;
  }
  const parsed = new Date(/^\d{4}-\d\d-\d\d$/.test(value) ? value + 'T23:59:59.999' : value).getTime();
  return Number.isFinite(parsed) ? parsed : Infinity;
}

export function deadlinePressure(load: number, hard: boolean): number {
  if (hard && load > 0.95) {
    const z = (load - 0.95) / 0.05;
    return -Math.log(0.05) + z + z * z / 2;
  }
  if (!hard && load > 0.6) return -Math.log(0.4) + (load - 0.6) / 0.4;
  return -Math.log1p(-load);
}

export function recurringDebt(task: Pick<Task, 'created_at' | 'completed_dates'>, today: Date, timezone?: string): number {
  let done: unknown;
  try { done = JSON.parse(task.completed_dates || '[]'); } catch {}
  const dates = new Set(Array.isArray(done) ? done : []);
  const created = new Date(task.created_at);
  if (!Number.isFinite(created.getTime())) return 0;

  if (timezone) {
    const createdKey = getAccountLocalDateKey(created, timezone);
    let cursorKey = getAccountLocalDateKey(today, timezone);
    let debt = 0;
    for (let age = 0; age < 40; age++) {
      cursorKey = addDaysToDateKey(cursorKey, -1);
      if (cursorKey < createdKey) break;
      if (!dates.has(cursorKey)) debt += 0.8 ** age;
    }
    return debt;
  }

  created.setHours(0, 0, 0, 0);
  const date = new Date(today);
  date.setHours(0, 0, 0, 0);
  let debt = 0;
  for (let age = 0; age < 40; age++) {
    date.setDate(date.getDate() - 1);
    if (date < created) break;
    const key = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
    if (!dates.has(key)) debt += 0.8 ** age;
  }
  return debt;
}

function getLocalHour(ms: number, timezone?: string): number {
  const d = new Date(ms);
  if (!timezone) return d.getHours();
  try {
    const h = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(d)
    );
    return Number.isFinite(h) ? h : d.getHours();
  } catch {
    return d.getHours();
  }
}

export interface Placement {
  index: number;
  start: number;
  minutes: number;
  rest: number;
}

interface State {
  cursor: [number, number];
  window: [number, number];
  used: [number, number];
  remaining: number[];
  debt: number[];
  last: [number, number];
  blocks: Placement[];
  cost: number;
  score: number;
  tie: number;
}

export interface SelectCalendarBlocksResult {
  placements: Placement[];
  rejectedReasons: Map<number, OptimizerRejectReason>;
}

export function selectCalendarBlocksDetailed(
  tasks: Task[],
  windows: Window[],
  future: Window[],
  options: {
    cap: number;
    rest: number;
    maxChunk: number;
    minChunk: number;
    allowSplit: boolean;
    advanceDeadlineDays?: number;
    debt?: Map<number, number>;
    timezone?: string;
    concurrentWindows?: Window[];
    concurrentFuture?: Window[];
    concurrentCap?: number;
    concurrentRest?: number;
  }
): SelectCalendarBlocksResult {
  const rejectedReasons = new Map<number, OptimizerRejectReason>();
  if (!tasks.length) return { placements: [], rejectedReasons };

  const trackWindows: [Window[], Window[]] = [
    windows,
    options.concurrentWindows ?? windows,
  ];
  const trackFuture: [Window[], Window[]] = [
    future,
    options.concurrentFuture ?? future,
  ];
  if (!trackWindows[0].length && !trackWindows[1].length) {
    tasks.forEach(t => rejectedReasons.set(t.id, 'outside_work_window'));
    return { placements: [], rejectedReasons };
  }

  const trackAllWindows: [Window[], Window[]] = [
    [...trackWindows[0], ...trackFuture[0]],
    [...trackWindows[1], ...trackFuture[1]],
  ];
  const day = trackWindows[0][0]?.day ?? trackWindows[1][0].day;
  const { cap, rest, maxChunk, minChunk, allowSplit, timezone } = options;
  const trackCap: [number, number] = [cap, options.concurrentCap ?? cap];
  const trackRest: [number, number] = [rest, options.concurrentRest ?? rest];
  const advanceDays = Math.max(0, Number(options.advanceDeadlineDays ?? 0));
  const earliestStart = Math.min(
    trackWindows[0][0]?.start ?? Infinity,
    trackWindows[1][0]?.start ?? Infinity
  );

  const items = tasks.map(task => {
    const duration = Math.max(1, Math.ceil(task.duration_minutes || 45));
    let plan: number[] = [];
    try {
      const value = JSON.parse(task.session_plan || 'null');
      if (Array.isArray(value) && value.every(n => Number.isInteger(n) && n > 0)) plan = value;
    } catch {}
    const importance = normalizeScoreTo100(task.importance, task.score_scale) / 100;
    const due = deadlineMs(task.deadline, timezone);
    const softTargetDue =
      Number.isFinite(due) && advanceDays > 0 && task.time_mode !== 'specific_date'
        ? Math.max(earliestStart, due - advanceDays * 86400_000)
        : due;
    const baseExtra = task.urgency_pace === 'urgent' ? 1 : task.urgency_pace === 'later' ? 0 : task.urgency_pace === 'soon' ? 0.5 : 0;
    return {
      duration,
      plan,
      planTotal: plan.reduce((a, b) => a + b, 0),
      importance,
      due,
      softTargetDue,
      hard: task.deadline_kind === 'hard' && Number.isFinite(due),
      concurrent: task.is_concurrent === 1,
      extra: task.time_mode === 'specific_date' ? Math.max(baseExtra, 0.85) : baseExtra,
      isLaterFlexible: task.time_mode === 'flexible' && task.urgency_pace === 'later',
      missed: task.time_mode === 'daily_fixed' ? recurringDebt(task, new Date(day), timezone) : 0,
    };
  });

  const hasTrack: [boolean, boolean] = [
    items.some(item => !item.concurrent),
    items.some(item => item.concurrent),
  ];

  const phase = (index: number, left: number) => {
    const { plan, planTotal } = items[index];
    if (!allowSplit) return left;
    let done = Math.max(0, planTotal - left);
    for (const minutes of plan) {
      if (done < minutes) return Math.min(left, minutes - done);
      done -= minutes;
    }
    return Math.ceil(left / Math.ceil(left / maxChunk));
  };

  const capacity = (track: 0 | 1, cursor: number, due: number, used: number) => {
    const byDay = new Map<number, number>();
    for (const w of trackAllWindows[track]) {
      const minutes = Math.floor((Math.min(w.end, due) - Math.max(w.start, cursor)) / MINUTE);
      if (minutes > 0) byDay.set(w.day, (byDay.get(w.day) || 0) + minutes);
    }
    let total = 0;
    for (const [key, value] of byDay) {
      total += Math.min(value, Math.max(0, trackCap[track] - (key === day ? used : 0)));
    }
    return total;
  };

  const pressure = (index: number, remaining: number, cursor: number, used: number) => {
    const { due, softTargetDue, hard, concurrent } = items[index];
    if (!remaining || !Number.isFinite(due)) return 0;
    const track: 0 | 1 = concurrent ? 1 : 0;
    const effectiveDue = hard ? due : softTargetDue;
    const available = capacity(track, cursor, effectiveDue, used);
    const load = remaining / Math.max(available, 1);
    const raw = deadlinePressure(load, hard) + (!hard ? Math.max(0, cursor - due) / (7 * 86400_000) : 0);
    return raw / (1 + raw);
  };

  const hard = items.map((item, i) => item.hard ? i : -1).filter(i => i >= 0).sort((a, b) => items[a].due - items[b].due);

  const checkTrackWitness = (track: 0 | 1, state: State, required: number[]): { ok: boolean; budgetExhausted: boolean } => {
    if (required.every(i => !state.remaining[i])) return { ok: true, budgetExhausted: false };
    const wins = trackAllWindows[track];
    const capT = trackCap[track];
    const restT = trackRest[track];
    let demand = 0;
    for (const i of required) {
      demand += state.remaining[i];
      if (demand > capacity(track, state.cursor[track], items[i].due, state.used[track])) {
        return { ok: false, budgetExhausted: false };
      }
    }
    const left = state.remaining.slice();
    let nodes = 0;
    let budgetExhausted = false;
    const visit = (window: number, cursor: number, used: number): boolean => {
      if (required.every(i => !left[i])) return true;
      if (++nodes > 512) {
        budgetExhausted = true;
        return false;
      }
      if (window >= wins.length) return false;
      const w = wins[window];
      if (cursor > w.end) {
        const nextW = wins[window + 1];
        return !!nextW && visit(window + 1, nextW.start, nextW.day === w.day ? used : 0);
      }
      // Prune early when remaining required work cannot possibly fit before earliest hard due
      let cumLeft = 0;
      for (const i of required) {
        if (!left[i]) continue;
        cumLeft += left[i];
        if (cursor + cumLeft * MINUTE > items[i].due && cumLeft > capacity(track, cursor, items[i].due, used)) {
          return false;
        }
      }
      for (const i of required) {
        if (!left[i]) continue;
        const minutes = phase(i, left[i]);
        const end = cursor + minutes * MINUTE;
        if (end > Math.min(w.end, items[i].due) || used + minutes > capT) continue;
        left[i] -= minutes;
        const next = end + restT * MINUTE <= w.end ? end + restT * MINUTE : end;
        if (visit(window, next, used + minutes)) return true;
        left[i] += minutes;
      }
      const next = wins[window + 1];
      return !!next && visit(window + 1, next.start, next.day === w.day ? used : 0);
    };
    return { ok: visit(state.window[track], state.cursor[track], state.used[track]), budgetExhausted };
  };

  const checkWitness = (state: State, required: number[]): { ok: boolean; budgetExhausted: boolean } => {
    const req0 = required.filter(i => !items[i].concurrent);
    const req1 = required.filter(i => items[i].concurrent);
    const r0 = checkTrackWitness(0, state, req0);
    if (!r0.ok) return r0;
    const r1 = checkTrackWitness(1, state, req1);
    return { ok: r0.ok && r1.ok, budgetExhausted: r0.budgetExhausted || r1.budgetExhausted };
  };

  const trackTerminal: [number, number] = [
    trackWindows[0].length ? trackWindows[0][trackWindows[0].length - 1].end : day,
    trackWindows[1].length ? trackWindows[1][trackWindows[1].length - 1].end : day,
  ];
  const initialCursor: [number, number] = [
    hasTrack[0] ? (trackWindows[0][0]?.start ?? trackTerminal[0]) : trackTerminal[0],
    hasTrack[1] ? (trackWindows[1][0]?.start ?? trackTerminal[1]) : trackTerminal[1],
  ];
  const initial: State = {
    cursor: initialCursor,
    window: [
      hasTrack[0] ? 0 : trackWindows[0].length,
      hasTrack[1] ? 0 : trackWindows[1].length,
    ],
    used: [0, 0],
    remaining: items.map(item => item.duration),
    debt: tasks.map(task => options.debt?.get(task.id) || 0),
    last: [-1, -1],
    blocks: [],
    cost: 0,
    score: 0,
    tie: 0,
  };

  const initialWitness = checkWitness(initial, hard);
  const initialBudgetExhaustedByIdx = new Map<number, boolean>();
  const required = initialWitness.ok
    ? hard
    : hard.reduce<number[]>((accepted, i) => {
        const next = [...accepted, i];
        const wRes = checkWitness(initial, next);
        if (!wRes.ok) {
          initialBudgetExhaustedByIdx.set(i, wRes.budgetExhausted);
          return accepted;
        }
        return next;
      }, []);
  const rejected = new Set(hard.filter(i => !required.includes(i)));
  for (const idx of rejected) {
    rejectedReasons.set(
      tasks[idx].id,
      initialBudgetExhaustedByIdx.get(idx) ? 'search_budget_exhausted' : 'hard_deadline_violation'
    );
  }

  const fairness = (debt: number[], remaining: number[]) =>
    debt.reduce((sum, d, i) => sum + (remaining[i] ? (d / BLOCK) ** 2 : 0), 0);

  const rank = (s: State) => {
    const progress = items.reduce((sum, item, i) => {
      const t: 0 | 1 = item.concurrent ? 1 : 0;
      const before = pressure(i, item.duration, trackTerminal[t], s.used[t]);
      const after = pressure(i, s.remaining[i], trackTerminal[t], s.used[t]);
      // Lower fill incentive for `later` flexible memos so they yield cleanly to real work
      const baseFill = item.isLaterFlexible ? 0.25 : 0.6;
      const value = baseFill + 2 * item.importance + 0.25 * item.extra + 0.15 * item.missed;
      return sum + ((s.remaining[i] - item.duration) * value +
        0.5 * (s.remaining[i] * after - item.duration * before)) / BLOCK;
    }, 0);
    return progress + 2 * fairness(s.debt, s.remaining) + s.cost;
  };

  const activeCap = (hasTrack[0] ? trackCap[0] : 0) + (hasTrack[1] ? trackCap[1] : 0);
  const topsis = (s: State) => {
    const total = items.reduce((sum, item) => sum + item.duration, 0);
    const costs = [
      items.reduce((sum, item, i) => sum + s.remaining[i] * item.importance, 0) / total,
      items.reduce((sum, item, i) => {
        const t: 0 | 1 = item.concurrent ? 1 : 0;
        return sum + s.remaining[i] * pressure(i, s.remaining[i], trackTerminal[t], 0);
      }, 0) / total,
      Math.min(1, fairness(s.debt, s.remaining) / items.length),
      Math.max(0, Math.min(1, s.cost / (1 + activeCap / BLOCK))),
    ];
    const good = Math.hypot(...costs);
    const bad = Math.hypot(...costs.map(x => 1 - x));
    return bad / (good + bad);
  };
  const compare = (a: State, b: State) => Math.round(a.score * 1000) - Math.round(b.score * 1000) || b.tie - a.tie;

  const beamWidth = hasTrack[0] && hasTrack[1] ? Math.max(WIDTH, 48) : WIDTH;
  let best: State | undefined;
  let beam = [initial];
  while (beam.length) {
    const next: State[] = [];
    for (const s of beam) {
      const done0 = s.window[0] >= trackWindows[0].length;
      const done1 = s.window[1] >= trackWindows[1].length;
      if (done0 && done1) {
        if (!best || compare(s, best) < 0) best = s;
        continue;
      }
      // Advance the track with the earlier chronological cursor so both tracks stay synchronized without redundant interleavings
      const track: 0 | 1 = !done0 && (done1 || s.cursor[0] <= s.cursor[1]) ? 0 : 1;
      const wins = trackWindows[track];
      const allWins = trackAllWindows[track];
      const capT = trackCap[track];
      const restT = trackRest[track];
      const w = wins[s.window[track]];
      const cur = s.cursor[track];
      const usedT = s.used[track];

      const push = (candidate: State) => {
        if (!checkWitness(candidate, required).ok) return;
        candidate.score = rank(candidate);
        candidate.tie = topsis(candidate);
        next.push(candidate);
      };

      const skipWindow = [...s.window] as [number, number];
      const skipCursor = [...s.cursor] as [number, number];
      const skipUsed = [...s.used] as [number, number];
      skipWindow[track] = s.window[track] + 1;
      skipCursor[track] = allWins[s.window[track] + 1]?.start ?? trackTerminal[track];
      skipUsed[track] = allWins[s.window[track] + 1]?.day === day ? usedT : 0;
      push({
        ...s,
        window: skipWindow,
        cursor: skipCursor,
        used: skipUsed,
      });

      const eligible = items.map((item, i) => {
        const itemTrack: 0 | 1 = item.concurrent ? 1 : 0;
        if (itemTrack !== track || rejected.has(i) || !s.remaining[i] || (item.hard && cur >= item.due)) return 0;
        const urgency = Math.min(1, 0.25 * item.extra + 0.75 * pressure(i, s.remaining[i], cur, usedT) + 0.15 * item.missed);
        return (0.2 + item.importance ** 2) * (1 + 0.5 * urgency);
      });
      for (const [i, weight] of eligible.entries()) {
        if (!weight) continue;
        const item = items[i];
        const desired = phase(i, s.remaining[i]);
        const fits = Math.floor((Math.min(w.end, item.hard ? item.due : Infinity) - cur) / MINUTE);
        const minutes = Math.min(desired, capT - usedT, fits);
        if (minutes <= 0 || (minutes < desired && (!allowSplit || item.hard || item.plan.length || minutes < minChunk))) continue;
        const end = cur + minutes * MINUTE;
        const pause = end + restT * MINUTE <= w.end ? restT : 0;
        const remaining = s.remaining.slice();
        remaining[i] -= minutes;
        const sum = eligible.reduce((a, b) => a + b, 0);
        const debt = s.debt.map((d, j) => {
          const jTrack: 0 | 1 = items[j].concurrent ? 1 : 0;
          if (jTrack !== track) return d;
          return d + minutes * eligible[j] / sum - (i === j ? minutes : 0);
        });
        // Mild fragment penalty scales gently so filling valid >= minChunk gaps still strictly beats leaving them empty
        const cut = minutes < desired ? (0.08 + 0.16 * (1 - minutes / desired) ** 2) * (minutes / BLOCK) : 0;
        const overdueWaiting = items.reduce((sumW, other, j) => {
          const jTrack: 0 | 1 = other.concurrent ? 1 : 0;
          if (jTrack !== track || j === i || !s.remaining[j] || other.hard || !Number.isFinite(other.due)) return sumW;
          const overdueDays = Math.max(0, (cur - other.due) / 86400_000);
          return sumW + (overdueDays > 0 ? 0.6 * other.importance * (1 + Math.min(overdueDays / 7, 1)) : 0);
        }, 0) * minutes / BLOCK;
        const switching = s.last[track] >= 0 && s.last[track] !== i ? 0.05 : 0;
        const night = getLocalHour(cur, timezone) < 6 ? 0.15 : 0;
        // Only grant onTime bonus when this block finishes the soft-deadline task before its due timestamp
        const onTime = !item.hard && remaining[i] === 0 && end <= item.due && Number.isFinite(item.due) ? 0.2 : 0;
        const delay = Math.max(0, cur - initialCursor[track]) / Math.max(MINUTE, trackTerminal[track] - initialCursor[track]);

        const nextCursor = [...s.cursor] as [number, number];
        const nextUsed = [...s.used] as [number, number];
        const nextLast = [...s.last] as [number, number];
        nextCursor[track] = end + pause * MINUTE;
        nextUsed[track] = usedT + minutes;
        nextLast[track] = i;

        push({
          ...s,
          cursor: nextCursor,
          used: nextUsed,
          remaining,
          debt,
          last: nextLast,
          blocks: [...s.blocks, { index: i, start: cur, minutes, rest: pause }],
          // Single-count fairness solely in rank() rather than double-counting in step cost
          cost: s.cost + cut + switching + overdueWaiting + (night - onTime + 0.08 * delay * item.importance) * minutes / BLOCK,
        });
      }
    }
    next.sort(compare);
    beam = next.slice(0, beamWidth);
  }
  if (best && options.debt) tasks.forEach((task, i) => options.debt!.set(task.id, best!.debt[i]));

  // Mark remaining unplaced tasks
  if (best) {
    tasks.forEach((task, i) => {
      if (best!.remaining[i] > 0 && !rejectedReasons.has(task.id)) {
        const t: 0 | 1 = items[i].concurrent ? 1 : 0;
        rejectedReasons.set(
          task.id,
          trackWindows[t].length === 0
            ? 'outside_work_window'
            : items[i].hard
              ? 'hard_deadline_violation'
              : 'insufficient_capacity'
        );
      }
    });
  }

  return { placements: best?.blocks || [], rejectedReasons };
}

export function selectCalendarBlocks(
  tasks: Task[],
  windows: Window[],
  future: Window[],
  options: {
    cap: number;
    rest: number;
    maxChunk: number;
    minChunk: number;
    allowSplit: boolean;
    advanceDeadlineDays?: number;
    debt?: Map<number, number>;
    timezone?: string;
    concurrentWindows?: Window[];
    concurrentFuture?: Window[];
    concurrentCap?: number;
    concurrentRest?: number;
  }
): Placement[] {
  return selectCalendarBlocksDetailed(tasks, windows, future, options).placements;
}
