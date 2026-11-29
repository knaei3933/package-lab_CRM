/**
 * M1 units vocabulary (design section 5).
 *
 * Film and filling live in separate unit domains. A quantity is always recorded
 * together with its unit, and a unit is always validated against the domain of
 * the table it is written to. Mixing across the film/filling boundary is a
 * validation error (HTTP 422), never a silent conversion.
 */
import { isAcceptedQuantity, QUANTITY_INVALID_MESSAGE_JA, QUANTITY_MAX } from './decimal-input.js';

export const FILM_UNITS = ['rolls', 'meters', 'sheets'] as const;
export const FILLING_UNITS = ['pods', 'pieces'] as const;
export const MEASURE_UNITS = [...FILM_UNITS, ...FILLING_UNITS] as const;

export type FilmUnit = (typeof FILM_UNITS)[number];
export type FillingUnit = (typeof FILLING_UNITS)[number];
export type MeasureUnit = (typeof MEASURE_UNITS)[number];
export type UnitDomain = 'film' | 'filling';

export type UnitValidation =
  | { ok: true; unit: MeasureUnit; domain: UnitDomain }
  | { ok: false; code: 'UNKNOWN_UNIT' | 'UNIT_DOMAIN_MISMATCH'; message: string };

export function isFilmUnit(unit: MeasureUnit): unit is FilmUnit {
  return (FILM_UNITS as readonly string[]).includes(unit);
}

export function unitDomainOf(unit: MeasureUnit): UnitDomain {
  return isFilmUnit(unit) ? 'film' : 'filling';
}

/**
 * Validates a raw request value against the unit vocabulary and the domain of
 * the table being written. Cross-domain units are rejected with
 * UNIT_DOMAIN_MISMATCH so they can never reach a line or delivery row.
 */
export function validateUnit(value: unknown, domain: UnitDomain): UnitValidation {
  if (typeof value !== 'string' || !(MEASURE_UNITS as readonly string[]).includes(value)) {
    return {
      ok: false,
      code: 'UNKNOWN_UNIT',
      message: `unit must be one of ${MEASURE_UNITS.join(', ')}; received ${String(value)}`
    };
  }
  const unit = value as MeasureUnit;
  const actual = unitDomainOf(unit);
  if (actual !== domain) {
    return {
      ok: false,
      code: 'UNIT_DOMAIN_MISMATCH',
      message: `unit ${unit} belongs to the ${actual} vocabulary and cannot be used on a ${domain} record`
    };
  }
  return { ok: true, unit, domain: actual };
}

export const MAX_QUANTITY = QUANTITY_MAX;

export type QuantityValidation =
  | { ok: true; quantity: number }
  | { ok: false; code: 'INVALID_QUANTITY'; message: string };

/**
 * Quantities are stored as numeric(14,3) and never re-derived from another row.
 * Zero, negative, non-finite, and values finer than 3 decimal places are
 * rejected before persistence (p7/decide, owner decision 2026-11-29: refuse,
 * never round). The earlier round-to-zero rule (0.0004 → 0.000 fails the `> 0`
 * CHECK) is part of this one: any positive value with at most 3 places is at
 * least 0.001. An exponent form is judged by its value (1e-7 has 7 places).
 */
export function validateQuantity(value: unknown): QuantityValidation {
  if (typeof value !== 'number' || !isAcceptedQuantity(value, MAX_QUANTITY)) {
    // The refusal names the rule, not the value sent (nothing typed is echoed back).
    return { ok: false, code: 'INVALID_QUANTITY', message: QUANTITY_INVALID_MESSAGE_JA };
  }
  return { ok: true, quantity: value };
}

/** Canonical numeric(14,3) text used for every persisted quantity. */
export function toQuantityString(quantity: number): string {
  return quantity.toFixed(3);
}

/** P0 R09: Japanese unit names for refusal texts (the enum value never reaches a person). */
export const UNIT_LABELS_JA: Readonly<Record<MeasureUnit, string>> = {
  rolls: 'ロール',
  meters: 'メートル',
  sheets: '枚',
  pods: 'ポッド',
  pieces: '個'
};
