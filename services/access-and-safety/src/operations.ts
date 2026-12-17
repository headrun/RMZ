import type { Context } from '@rmz/service-runtime';
import type { Authority } from '@rmz/contracts/core';
import { checkVersion, date, dutyBinding, ensure, istDay, type Input, type Output, Partition } from './model.ts';
import { Passes } from './passes.ts';
import { Safety } from './safety.ts';

type Progress = Output<'getPatrolRound'> & { assignment: string; startsAt: string; team: string };
type Proof = { checkpointId: string; roundId: string; actor: string; shiftId: string; at: string };
function view(round: Progress) {
  const { roundId, dueAt, remainingCheckpointIds, completedAt, version } = round;
  return { roundId, dueAt, remainingCheckpointIds: [...remainingCheckpointIds], completedAt, version };
}

export class Operations {
  readonly passes: Passes;
  readonly safety: Safety;
  private readonly rounds: Map<string, Progress>;
  private readonly proofs: Map<string, Proof>;
  constructor(readonly partition: Partition) {
    this.rounds = partition.map('patrolRounds');
    this.proofs = partition.map('checkpointProofs');
    const seeded = partition.set('roundsSeeded');
    this.passes = new Passes(partition);
    this.safety = new Safety(partition);
    for (const { roundId, dutyId, startsAt, dueAt, checkpointIds } of partition.site.rounds) {
      if (seeded.has(roundId)) continue;
      const duty = partition.site.duties.find(d => d.dutyId === dutyId);
      ensure(checkpointIds.length && new Set(checkpointIds).size === checkpointIds.length
        && Date.parse(dueAt) > Date.parse(startsAt) && duty && !this.rounds.has(roundId), 'INVALID_INPUT');
      this.rounds.set(roundId, {
        roundId, assignment: dutyBinding(duty), team: partition.site.teamId, startsAt, dueAt,
        remainingCheckpointIds: [...checkpointIds], version: 1,
      });
      seeded.add(roundId);
    }
  }

  private round(actor: Authority, id: string, readOnly: boolean) {
    const round = this.rounds.get(id);
    ensure(round && round.team === this.partition.site.teamId, 'NOT_FOUND');
    if (!readOnly || !this.partition.supervisor(actor)) ensure(dutyBinding(this.partition.guard(actor)) === round.assignment);
    return round;
  }

  getRound(actor: Authority, id: string) {
    return view(this.round(actor, id, true));
  }

  record(actor: Authority, input: Input<'recordPatrolCheckpoint'>) {
    const { roundId, checkpointId, proofId } = input;
    const round = this.round(actor, roundId, false);
    checkVersion(round.version, input.expectedVersion);
    const { now, options } = this.partition;
    ensure(now() >= Date.parse(round.startsAt) && !round.completedAt, 'CONFLICT');
    ensure(round.remainingCheckpointIds.includes(checkpointId) && !this.proofs.has(proofId), 'CONFLICT');
    ensure(options.verifyCheckpoint, 'UNAVAILABLE');
    ensure(actor.shiftId && options.verifyCheckpoint(actor, input) === true);
    const at = date(now());
    this.proofs.set(proofId, { checkpointId, roundId, actor: actor.principal, shiftId: actor.shiftId, at });
    round.remainingCheckpointIds = round.remainingCheckpointIds.filter(p => p !== checkpointId);
    if (!round.remainingCheckpointIds.length) round.completedAt = at;
    round.version++;
    return view(round);
  }

  overview(context: Context, input: Input<'getSecurityOverview'>) {
    ensure(this.partition.supervisor(context.authority));
    const now = this.partition.now();
    const day = input.day ?? istDay(now);
    ensure(day <= istDay(now), 'INVALID_INPUT');
    const start = Date.parse(day + 'T00:00:00+05:30');
    const at = Math.min(start + 86_400_000 - 1, now);
    const rows: Output<'getSecurityOverview'>['rows'] = [];
    for (const reader of this.partition.site.readers) {
      if (reader.purpose === 'GATE' || reader.purpose === 'TURNSTILE') {
        rows.push({ kind: 'GATE', gateId: reader.readerId, status: at === now ? reader.status : 'UNKNOWN',
          denied: this.passes.denied(reader.readerId, day).length });
      }
    }
    if (at === now) for (const { dutyId, zoneId } of this.partition.activeDuties()) rows.push({ kind: 'DUTY', dutyId, zoneId });
    let roundsDue = 0, roundsOnTime = 0, closedIncidents = 0, openIncidents = 0;
    for (const round of this.rounds.values()) {
      if (round.team !== this.partition.site.teamId) continue;
      const due = Date.parse(round.dueAt);
      if (istDay(due) !== day) continue;
      const completedAt = round.completedAt && Date.parse(round.completedAt) <= at ? round.completedAt : undefined;
      rows.push({ kind: 'ROUND', roundId: round.roundId, dueAt: round.dueAt, completedAt });
      roundsDue++;
      if (completedAt && Date.parse(completedAt) <= due) roundsOnTime++;
    }
    for (const row of this.safety.overview(start, at)) {
      if (row.kind !== 'INCIDENT') continue;
      if (row.incident.state === 'CLOSED') {
        closedIncidents++;
      } else openIncidents++;
      rows.push(row);
    }
    const { items, nextCursor } = this.partition.page(rows, context, input, day);
    return { asOf: date(at), day, openIncidents, closedIncidents, roundsDue, roundsOnTime, rows: items, nextCursor };
  }
}
