import { Injectable } from '@angular/core';
import { GameStateStore } from '../../core/services/game-state.store';
import { GameEngineService } from '../../core/services/game-engine.service';
import { GraphMetricsService } from '../../core/services/graph-metrics.service';
import { TransportType } from '../../core/enums/transport-type.enum';
import { Detective, MisterXLogEntry } from '../../core/models/player.model';
import { AiDecision, DetectiveStrategy } from './strategy.types';

/**
 * ============================================================================
 * ZONEN-/KNOTENPUNKT-KONTROLLE – ÜBERSICHT
 * ============================================================================
 *
 * Andere Herangehensweise als die beiden anderen Strategien: Statt Mister X
 * aktiv zu suchen oder zu verfolgen, bekommt JEDER Detektiv zu Rundenbeginn
 * einen FESTEN, exklusiven "Heimatknoten" zugewiesen (eine Station mit hoher
 * Degree-Centrality, verteilt über das Spielfeld). Diese Zuweisung bleibt für
 * die GESAMTE Partie stabil (anders als Phase A/B, wo Ziele jede Runde neu
 * berechnet werden).
 *
 * Solange Mister X nicht aufgetaucht ist, PATROUILLIERT jeder Detektiv nur in
 * der unmittelbaren Umgebung seines Hubs (da Ziehen Pflicht ist, kann er nicht
 * buchstäblich "stehen bleiben" – stattdessen pendelt er zu seinem Hub bzw.
 * zwischen dessen bestvernetzten Nachbarstationen). Das Spielfeld bleibt so
 * durchgehend UND gleichmäßig abgedeckt, ohne dass Zeit in weite,
 * möglicherweise falsche Verfolgungswege investiert wird.
 *
 * Sobald Mister X aufgetaucht ist, schaltet der Detektiv auf direkte
 * Verfolgung der zuletzt bekannten Position um (einfache Dijkstra-Verfolgung,
 * bewusst ohne die aufwendige Wolken-/Bayes-Logik der anderen Strategien –
 * der Clou dieser Strategie liegt in der PATROUILLE, nicht in der Verfolgung).
 *
 * Idee dahinter (aus der Literatur zu Verfolgungsspielen auf Graphen bekannt
 * als "Zonen-Kontrolle" bzw. "Cop-Number"-Ansätze): Wenn genügend Detektive
 * die wichtigsten Knotenpunkte dauerhaft kontrollieren, wird Mister X'
 * Bewegungsspielraum bei JEDEM Auftauchen bereits stark eingeschränkt, selbst
 * wenn kein Detektiv aktiv in seine Richtung unterwegs war.
 * ============================================================================
 */
@Injectable({ providedIn: 'root' })
export class DetectiveZoneControlStrategyService implements DetectiveStrategy {
  readonly id = 'detective-zone-control-v1';
  readonly label = 'Zonen-Kontrolle (feste Hubs + Patrouille)';
  readonly description =
    'Jeder Detektiv bewacht dauerhaft einen eigenen, zentralen Knotenpunkt (Patrouille), statt ' +
    'Mister X aktiv zu suchen. Erst nach einem Auftauchen wechselt er in direkte Verfolgung. ' +
    'Deckt das Spielfeld gleichmäßig ab, statt Zeit in evtl. falsche Verfolgungswege zu stecken.';

  /** Fest zugewiesener Hub je Detektiv, für die gesamte Partie stabil. */
  private assignedHubs = new Map<string, number>();

  constructor(
    private readonly store: GameStateStore,
    private readonly engine: GameEngineService,
    private readonly metrics: GraphMetricsService
  ) {}

  decideMove(detectiveId: string): AiDecision | null {
    this.assignHubsIfNeeded();

    const state = this.store.gameState();
    const detective = state.detectives.find(d => d.id === detectiveId);
    if (!detective) return null;

    const validMoves = this.engine.getValidMovesForDetective(detectiveId);
    if (validMoves.length === 0) return null;

    const lastKnown = this.findLastKnownMisterXPosition(state.misterX.moveLog);

    if (lastKnown !== null) {
      return this.pursueTarget(detective, validMoves, lastKnown.station, 'Verfolgungsmodus');
    }

    const hub = this.assignedHubs.get(detectiveId) ?? detective.position;

    if (detective.position !== hub) {
      return this.pursueTarget(detective, validMoves, hub, 'Rückkehr zur Zone');
    }

    // Bereits am Hub: zur nächstvernetzten Nachbarstation "patrouillieren" (Zugzwang),
    // von wo aus die Rückkehr zum Hub im nächsten Zug wieder möglich ist.
    const centrality = this.metrics.getDegreeCentrality();
    let bestMove = validMoves[0];
    let bestScore = -Infinity;
    for (const move of validMoves) {
      const score = centrality.get(move.to) ?? 0;
      if (score > bestScore) {
        bestScore = score;
        bestMove = move;
      }
    }

    return {
      move: bestMove,
      rationale:
        `[${this.label}] Detektiv ${detective.color} patrouilliert um seinen Hub ${hub} ` +
        `(kein Auftauchen bekannt). Zieht mit ${bestMove.transport} zur gut vernetzten Nachbarstation ${bestMove.to}.`
    };
  }

  invalidatePlan(): void {
    this.assignedHubs.clear();
  }

  // ---------------------------------------------------------------------

  private pursueTarget(
    detective: Detective,
    validMoves: { to: number; transport: TransportType }[],
    target: number,
    modeLabel: string
  ): AiDecision {
    let bestMove = validMoves[0];
    let bestDistance = Infinity;

    for (const move of validMoves) {
      const key = move.transport as TransportType.Taxi | TransportType.Bus | TransportType.UBahn;
      const ticketsAfter = { ...detective.tickets, [key]: detective.tickets[key] - 1 };
      const d = this.metrics.dijkstra(move.to, ticketsAfter).distances.get(target) ?? Infinity;
      if (d < bestDistance) {
        bestDistance = d;
        bestMove = move;
      }
    }

    return {
      move: bestMove,
      rationale:
        `[${this.label}] Detektiv ${detective.color}: ${modeLabel} Richtung Station ${target}. ` +
        `Fährt mit ${bestMove.transport} nach ${bestMove.to} (verbleibende Distanz: ${bestDistance}).`
    };
  }

  /** Weist jedem Detektiv einmalig einen eigenen, zentralen Hub zu (Greedy-Zuordnung, siehe andere Strategien). */
  private assignHubsIfNeeded(): void {
    const state = this.store.gameState();
    if (this.assignedHubs.size === state.detectives.length) return;

    const candidates = this.metrics.getTopCentralStations(Math.max(state.detectives.length * 4, 12));

    interface Pair { detectiveId: string; candidate: number; distance: number; }
    const pairs: Pair[] = [];
    for (const detective of state.detectives) {
      const distances = this.metrics.dijkstra(detective.position, detective.tickets).distances;
      for (const candidate of candidates) {
        pairs.push({ detectiveId: detective.id, candidate, distance: distances.get(candidate) ?? Infinity });
      }
    }
    pairs.sort((a, b) => a.distance - b.distance);

    const claimed = new Set<number>();
    const assigned = new Set<string>();
    for (const pair of pairs) {
      if (assigned.has(pair.detectiveId) || claimed.has(pair.candidate) || pair.distance === Infinity) continue;
      this.assignedHubs.set(pair.detectiveId, pair.candidate);
      assigned.add(pair.detectiveId);
      claimed.add(pair.candidate);
    }
  }

  private findLastKnownMisterXPosition(log: MisterXLogEntry[]): { station: number; round: number } | null {
    for (let i = log.length - 1; i >= 0; i--) {
      if (log[i].revealedStation !== null) {
        return { station: log[i].revealedStation as number, round: log[i].round };
      }
    }
    return null;
  }
}
