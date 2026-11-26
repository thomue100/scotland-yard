import { Injectable } from '@angular/core';
import { GameStateStore } from '../../core/services/game-state.store';
import { GameEngineService } from '../../core/services/game-engine.service';
import { GraphMetricsService } from '../../core/services/graph-metrics.service';
import { GameGraphService } from '../../core/services/game-graph.service';
import { TransportType } from '../../core/enums/transport-type.enum';
import { MisterXLogEntry } from '../../core/models/player.model';
import { AiDecision, DetectiveStrategy } from './strategy.types';

/**
 * ============================================================================
 * GIERIG OHNE KOORDINATION – bewusster Vergleichswert
 * ============================================================================
 *
 * Nutzt EXAKT dieselbe Informationsgrundlage wie DetectiveAiStrategyService
 * (Degree-Centrality-Suche vor dem ersten Auftauchen, danach eine BFS-Wolke
 * um die letzte bekannte Position), aber OHNE die Greedy-Zuordnung, die dort
 * dafür sorgt, dass sich die Detektive auf verschiedene Zielkandidaten
 * verteilen. Hier verfolgt JEDER Detektiv unabhängig einfach seinen EIGENEN
 * nächstgelegenen Kandidaten – mehrere Detektive können dabei zum selben
 * Knoten rennen ("Pulkbildung"), während andere Bereiche des Spielfelds
 * ungedeckt bleiben.
 *
 * Zweck: Vergleichsmaßstab, um den Wert der Koordination selbst zu beziffern.
 * Falls diese Strategie in Simulationen deutlich schlechter abschneidet als
 * DetectiveAiStrategyService (bei ansonsten identischer Information), belegt
 * das direkt, dass die Einkesselung/Zielzuweisung einen echten Unterschied
 * macht – nicht nur die Informationsbeschaffung an sich.
 * ============================================================================
 */
@Injectable({ providedIn: 'root' })
export class DetectiveGreedyUncoordinatedStrategyService implements DetectiveStrategy {
  readonly id = 'detective-greedy-uncoordinated-v1';
  readonly label = 'Gierig ohne Koordination (Vergleichswert)';
  readonly description =
    'Gleiche Informationslage wie die Phase-A/B/C-Strategie, aber jeder Detektiv verfolgt ' +
    'unabhängig sein eigenes nächstes Ziel ohne Rücksicht auf die anderen – kann zu ' +
    'Pulkbildung führen. Dient als Vergleichswert, um den Nutzen der Koordination zu zeigen.';

  constructor(
    private readonly store: GameStateStore,
    private readonly engine: GameEngineService,
    private readonly graph: GameGraphService,
    private readonly metrics: GraphMetricsService
  ) {}

  decideMove(detectiveId: string): AiDecision | null {
    const state = this.store.gameState();
    const detective = state.detectives.find(d => d.id === detectiveId);
    if (!detective) return null;

    const validMoves = this.engine.getValidMovesForDetective(detectiveId);
    if (validMoves.length === 0) return null;

    const lastKnown = this.findLastKnownMisterXPosition(state.misterX.moveLog);
    const candidates = lastKnown === null
      ? this.metrics.getTopCentralStations(8)
      : Array.from(
          this.metrics.bfsReachableWithinHops(
            lastKnown.station,
            Math.max(state.round - lastKnown.round, 1),
            new Set([TransportType.Taxi, TransportType.Bus, TransportType.UBahn])
          )
        );

    // Jeder Detektiv wählt UNABHÄNGIG seinen eigenen nächstgelegenen Kandidaten
    // (kein Abgleich mit anderen Detektiven, siehe Klassen-Kommentar).
    const distancesFromHere = this.metrics.dijkstra(detective.position, detective.tickets).distances;
    let target = candidates[0];
    let bestCandidateDistance = Infinity;
    for (const c of candidates) {
      const d = distancesFromHere.get(c) ?? Infinity;
      if (d < bestCandidateDistance) {
        bestCandidateDistance = d;
        target = c;
      }
    }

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
        `[${this.label}] Detektiv ${detective.color} verfolgt eigenständig Zielstation ${target} ` +
        `(keine Abstimmung mit anderen Detektiven). Fährt mit ${bestMove.transport} nach ${bestMove.to}.`
    };
  }

  /** Kein gemeinsamer Rundenplan nötig – jeder Detektiv entscheidet komplett unabhängig. */
  invalidatePlan(): void {}

  private findLastKnownMisterXPosition(log: MisterXLogEntry[]): { station: number; round: number } | null {
    for (let i = log.length - 1; i >= 0; i--) {
      if (log[i].revealedStation !== null) {
        return { station: log[i].revealedStation as number, round: log[i].round };
      }
    }
    return null;
  }
}
