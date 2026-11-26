import { Injectable } from '@angular/core';
import { GameStateStore } from '../../core/services/game-state.store';
import { GameEngineService, MoveOption } from '../../core/services/game-engine.service';
import { GraphMetricsService } from '../../core/services/graph-metrics.service';
import { GameGraphService } from '../../core/services/game-graph.service';
import { TransportType } from '../../core/enums/transport-type.enum';
import { Detective, MisterXLogEntry } from '../../core/models/player.model';
import { AiDecision, DetectiveStrategy } from './strategy.types';

/**
 * ============================================================================
 * BAYES'SCHE WAHRSCHEINLICHKEITS-VERFOLGUNG – ÜBERSICHT
 * ============================================================================
 *
 * DetectiveAiStrategyService (Phase A/B/C) verwaltet Unsicherheit über Mister
 * X' Position als grobe "Wolke" (alle Stationen erreichbar innerhalb von N
 * Runden seit der letzten Auftauch-Runde). Das ist einfach, aber ungenau: die
 * Wolke wird zwischen zwei Auftauch-Runden immer größer und nutzt dabei NICHT
 * aus, dass wir jede Runde (außer bei Black Tickets) das benutzte Verkehrsmittel
 * kennen – eine wertvolle Information, die viele Positionen sofort ausschließt.
 *
 * Diese Strategie führt stattdessen eine ECHTE Wahrscheinlichkeitsverteilung
 * über alle 199 Stationen (analog zum "Forward Algorithm" bei Hidden-Markov-
 * Modellen):
 *
 * 1. Start: Gleichverteilung über alle Stationen (wir wissen nichts).
 * 2. Jede Mister-X-Runde wird nachträglich in die Verteilung eingearbeitet:
 *    - Ist das Verkehrsmittel bekannt (kein Black Ticket): Die Wahrscheinlichkeits-
 *      masse jeder Station wird NUR entlang der Kanten DIESES Verkehrsmittels auf
 *      die Nachbarn verteilt. Stationen ohne passende Kante scheiden aus (ihre
 *      Masse verschwindet) – exakt das Prinzip, das ein Detektiv am Spieltisch
 *      auch nutzen würde ("er kam mit dem Bus, also kann er jetzt nicht an einer
 *      reinen Taxi-Sackgasse sein").
 *    - War es ein Black Ticket: Masse verteilt sich auf ALLE Kantentypen (wir
 *      wissen nichts über das Verkehrsmittel).
 *    - Ist es eine Auftauch-Runde: die Verteilung wird auf 100% an der
 *      aufgedeckten Station "zurückgesetzt" (wir wissen es dann sicher).
 * 3. Zielauswahl: die Top-N Stationen mit der höchsten Wahrscheinlichkeit
 *    werden als Kandidaten genommen und (wie bei Phase B) per Greedy-Zuordnung
 *    auf die Detektive verteilt (Einkesselung, keine Pulkbildung).
 *
 * Erwartung: schärfere, kleinere "Verdachtszonen" als die reine BFS-Wolke,
 * besonders in den Runden kurz VOR einer Auftauch-Runde, wenn die Wolke der
 * Phase-Strategie am größten (und am ungenauesten) wäre.
 * ============================================================================
 */
@Injectable({ providedIn: 'root' })
export class DetectiveBayesianStrategyService implements DetectiveStrategy {
  readonly id = 'detective-bayesian-v1';
  readonly label = 'Bayes\'sche Wahrscheinlichkeits-Verfolgung';
  readonly description =
    'Führt eine echte Wahrscheinlichkeitsverteilung über alle Stationen (statt einer groben ' +
    'Wolke) und schärft sie jede Runde anhand des beobachteten Verkehrsmittels – ähnlich einem ' +
    'Hidden-Markov-Modell. Sollte präzisere Zielauswahl liefern als die reine BFS-Wolke.';

  /** Wahrscheinlichkeit je Station, dass Mister X dort gerade steht. Summe = 1. */
  private belief = new Map<number, number>();
  /** Wie viele Einträge der Fahrtentafel bereits in "belief" eingearbeitet wurden. */
  private processedLogLength = 0;

  private roundAssignments = new Map<string, number>();
  private assignmentsPlannedForRound = -1;

  constructor(
    private readonly store: GameStateStore,
    private readonly engine: GameEngineService,
    private readonly graph: GameGraphService,
    private readonly metrics: GraphMetricsService
  ) {}

  decideMove(detectiveId: string): AiDecision | null {
    this.updateBeliefIfNeeded();
    this.planRoundIfNeeded();

    const state = this.store.gameState();
    const detective = state.detectives.find(d => d.id === detectiveId);
    if (!detective) return null;

    const validMoves = this.engine.getValidMovesForDetective(detectiveId);
    if (validMoves.length === 0) return null;

    const target = this.roundAssignments.get(detectiveId);
    if (target === undefined) {
      return { move: validMoves[0], rationale: 'Kein Planungsziel vorhanden (Fallback).' };
    }

    let bestMove = validMoves[0];
    let bestDistance = Infinity;

    for (const move of validMoves) {
      const key = move.transport as TransportType.Taxi | TransportType.Bus | TransportType.UBahn;
      const ticketsAfter = { ...detective.tickets, [key]: detective.tickets[key] - 1 };
      const distances = this.metrics.dijkstra(move.to, ticketsAfter).distances;
      const d = distances.get(target) ?? Infinity;
      if (d < bestDistance) {
        bestDistance = d;
        bestMove = move;
      }
    }

    const targetProb = ((this.belief.get(target) ?? 0) * 100).toFixed(1);
    return {
      move: bestMove,
      rationale:
        `[${this.label}] Detektiv ${detective.color}: Zielstation ${target} hat aktuell die ` +
        `höchste geschätzte Aufenthaltswahrscheinlichkeit (${targetProb}%). ` +
        `Fährt mit ${bestMove.transport} nach ${bestMove.to} (verbleibende Distanz: ${bestDistance}).`
    };
  }

  invalidatePlan(): void {
    this.belief = this.uniformBelief();
    this.processedLogLength = 0;
    this.roundAssignments.clear();
    this.assignmentsPlannedForRound = -1;
  }

  // ---------------------------------------------------------------------
  // Belief-Update (Forward-Algorithmus)
  // ---------------------------------------------------------------------

  private uniformBelief(): Map<number, number> {
    const stations = this.graph.getAllStations('klassisch'); // Topologie ist variantenunabhängig
    const p = 1 / stations.length;
    return new Map(stations.map(s => [s.id, p]));
  }

  private updateBeliefIfNeeded(): void {
    if (this.belief.size === 0) this.belief = this.uniformBelief();

    const log = this.store.gameState().misterX.moveLog;
    while (this.processedLogLength < log.length) {
      const entry = log[this.processedLogLength];
      this.belief = this.diffuseBelief(this.belief, entry);
      if (entry.revealedStation !== null) {
        // Auftauch-Runde: wir wissen es jetzt sicher, Verteilung zurücksetzen.
        this.belief = new Map([[entry.revealedStation, 1]]);
      }
      this.processedLogLength++;
    }
  }

  /**
   * Ein Schritt des Forward-Algorithmus: verteilt die Wahrscheinlichkeitsmasse
   * jeder Station auf ihre Nachbarn, passend zum in "entry" beobachteten
   * Verkehrsmittel (oder auf ALLE Nachbarn, falls Black Ticket = unbekannt).
   */
  private diffuseBelief(belief: Map<number, number>, entry: MisterXLogEntry): Map<number, number> {
    const next = new Map<number, number>();
    const addMass = (station: number, mass: number) => next.set(station, (next.get(station) ?? 0) + mass);

    for (const [station, prob] of belief) {
      if (prob <= 0) continue;

      const neighbors = entry.transportRevealed
        ? this.graph.getNeighbors(station).filter(e => e.transport === entry.transportUsed)
        : this.graph.getNeighbors(station); // Black Ticket: Verkehrsmittel unbekannt -> alle Kanten möglich

      if (neighbors.length === 0) {
        // Diese Station kann Mister X' tatsächliche Herkunft nicht gewesen sein
        // (keine passende Kante) – ihre Wahrscheinlichkeitsmasse verschwindet
        // einfach (klassisches Ausschlussprinzip der Bayes-Filterung).
        continue;
      }

      const share = prob / neighbors.length;
      for (const n of neighbors) addMass(n.to, share);
    }

    return this.normalize(next);
  }

  private normalize(belief: Map<number, number>): Map<number, number> {
    const total = Array.from(belief.values()).reduce((a, b) => a + b, 0);
    if (total <= 0) return this.uniformBelief(); // Sicherheitsnetz gegen Rundungsfehler/Sackgassen-Kollaps
    const normalized = new Map<number, number>();
    for (const [station, mass] of belief) normalized.set(station, mass / total);
    return normalized;
  }

  // ---------------------------------------------------------------------
  // Rundenplanung (Ziel-Zuweisung) – analog zu DetectiveAiStrategyService,
  // aber Kandidaten kommen aus den Top-Wahrscheinlichkeiten statt aus einer
  // binären "erreichbar/nicht erreichbar"-Wolke.
  // ---------------------------------------------------------------------

  private planRoundIfNeeded(): void {
    const state = this.store.gameState();
    if (this.assignmentsPlannedForRound === state.round && this.roundAssignments.size === state.detectives.length) {
      return;
    }
    this.assignmentsPlannedForRound = state.round;

    const candidateCount = Math.max(state.detectives.length * 4, 12);
    const candidates = Array.from(this.belief.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, candidateCount)
      .map(([stationId]) => stationId);

    this.roundAssignments = this.assignDistinctTargets(state.detectives, candidates);
  }

  /** Greedy-Zuordnung Detektiv->Zielstation, identisches Prinzip wie in DetectiveAiStrategyService. */
  private assignDistinctTargets(detectives: Detective[], candidates: number[]): Map<string, number> {
    const assignment = new Map<string, number>();
    if (candidates.length === 0 || detectives.length === 0) return assignment;

    interface Pair { detectiveId: string; candidate: number; distance: number; }
    const pairs: Pair[] = [];

    for (const detective of detectives) {
      const distances = this.metrics.dijkstra(detective.position, detective.tickets).distances;
      for (const candidate of candidates) {
        pairs.push({ detectiveId: detective.id, candidate, distance: distances.get(candidate) ?? Infinity });
      }
    }

    pairs.sort((a, b) => a.distance - b.distance);

    const claimedCandidates = new Set<number>();
    const assignedDetectives = new Set<string>();

    for (const pair of pairs) {
      if (assignedDetectives.has(pair.detectiveId)) continue;
      if (claimedCandidates.has(pair.candidate)) continue;
      if (pair.distance === Infinity) continue;
      assignment.set(pair.detectiveId, pair.candidate);
      assignedDetectives.add(pair.detectiveId);
      claimedCandidates.add(pair.candidate);
    }

    for (const detective of detectives) {
      if (assignedDetectives.has(detective.id)) continue;
      const fallback = pairs.find(p => p.detectiveId === detective.id && p.distance < Infinity);
      if (fallback) assignment.set(detective.id, fallback.candidate);
    }

    return assignment;
  }
}
