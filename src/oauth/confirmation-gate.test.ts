// ABOUTME: Tests how CONFIRMATION_GATE and CONFIRMATION_TESTERS are read into the gate mode and tester set.
// ABOUTME: Also covers CONFIRMATION_REQUIRED, the accounts that need Confirmation while the gate is off.
// ABOUTME: Covers unknown values, case, separators, and that malformed testers are never echoed to the logs.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Bindings } from '../types'
import {
  confirmationGate,
  confirmationGateFor,
  confirmationRequiredAccounts,
  confirmationTesters,
  isConfirmationRequiredFor,
  isConfirmationTester,
} from './confirmation-gate'

const env = (vars: Partial<Bindings>) => vars as Bindings
const A = 'a'.repeat(64)
const B = 'b'.repeat(64)

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
afterEach(() => { vi.restoreAllMocks() })

describe('CONFIRMATION_GATE', () => {
  it.each([
    [undefined, 'off'],
    ['off', 'off'],
    ['shadow', 'shadow'],
    ['on', 'on'],
    [' On ', 'on'],
    ['SHADOW', 'shadow'],
  ])('reads %j as %j', (value, mode) => {
    expect(confirmationGate(env({ CONFIRMATION_GATE: value }))).toBe(mode)
    expect(console.warn).not.toHaveBeenCalled()
  })

  it.each(['onn', '', 'true', 'enabled'])('treats %j as off, and says so', (value) => {
    expect(confirmationGate(env({ CONFIRMATION_GATE: value }))).toBe('off')
    expect(console.warn).toHaveBeenCalledTimes(1)
  })

  it('warns once for a repeated unknown gate value', () => {
    expect(confirmationGate(env({ CONFIRMATION_GATE: 'gate-memo-once' }))).toBe('off')
    expect(confirmationGate(env({ CONFIRMATION_GATE: 'gate-memo-once' }))).toBe('off')
    expect(console.warn).toHaveBeenCalledTimes(1)
  })
})

describe('CONFIRMATION_TESTERS', () => {
  it('reads testers separated by commas or spaces', () => {
    expect([...confirmationTesters(env({ CONFIRMATION_TESTERS: `${A}, ${B}\n${A}` }))].sort()).toEqual([A, B])
  })

  it('lowercases an uppercase tester', () => {
    expect(isConfirmationTester(env({ CONFIRMATION_TESTERS: A.toUpperCase() }), A)).toBe(true)
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('matches a pubkey given in uppercase', () => {
    expect(isConfirmationTester(env({ CONFIRMATION_TESTERS: A }), A.toUpperCase())).toBe(true)
    expect(isConfirmationTester(env({ CONFIRMATION_TESTERS: A }), B)).toBe(false)
  })

  it('ignores npub and malformed testers without echoing them', () => {
    const npub = 'npub1' + 'q'.repeat(58)
    const short = 'c'.repeat(63)
    const set = confirmationTesters(env({ CONFIRMATION_TESTERS: `${npub} ${short} ${B}` }))
    expect([...set]).toEqual([B])
    expect(console.warn).toHaveBeenCalledTimes(1)
    const logged = JSON.stringify(vi.mocked(console.warn).mock.calls)
    expect(logged).not.toContain(npub)
    expect(logged).not.toContain(short)
    expect(logged).toContain('has 2 entries that are not 64-character hex pubkeys')
  })

  it('warns once for a repeated malformed list', () => {
    const value = `tester-memo-once ${A}`
    confirmationTesters(env({ CONFIRMATION_TESTERS: value }))
    confirmationTesters(env({ CONFIRMATION_TESTERS: value }))
    expect(console.warn).toHaveBeenCalledTimes(1)
  })

  it('has no testers when unset', () => {
    expect(confirmationTesters(env({})).size).toBe(0)
  })
})

describe('CONFIRMATION_REQUIRED', () => {
  it('confirmationGateFor returns on for a listed pubkey while the gate is off', () => {
    expect(confirmationGateFor(env({ CONFIRMATION_REQUIRED: A }), A)).toBe('on')
    expect(isConfirmationRequiredFor(env({ CONFIRMATION_REQUIRED: A }), A.toUpperCase())).toBe(true)
  })

  it('confirmationGateFor returns on for a listed pubkey while the gate is shadow', () => {
    expect(confirmationGateFor(env({ CONFIRMATION_GATE: 'shadow', CONFIRMATION_REQUIRED: A }), A)).toBe('on')
  })

  it('confirmationGateFor returns the global mode for an unlisted pubkey', () => {
    for (const mode of ['off', 'shadow', 'on'] as const) {
      expect(confirmationGateFor(env({ CONFIRMATION_GATE: mode, CONFIRMATION_REQUIRED: A }), B)).toBe(mode)
    }
    expect(confirmationGateFor(env({}), B)).toBe('off')
  })

  it('accepts uppercase and separators, drops malformed entries with a count-only warning', () => {
    const npub = 'npub1' + 'q'.repeat(58)
    const short = 'd'.repeat(63)
    const set = confirmationRequiredAccounts(env({ CONFIRMATION_REQUIRED: `${A.toUpperCase()}, ${npub}\n${short} ${B}` }))
    expect([...set].sort()).toEqual([A, B])
    expect(console.warn).toHaveBeenCalledTimes(1)
    const logged = JSON.stringify(vi.mocked(console.warn).mock.calls)
    expect(logged).toContain('CONFIRMATION_REQUIRED')
    expect(logged).toContain('has 2 entries')
    expect(logged).not.toContain(npub)
    expect(logged).not.toContain(short)
  })

  it('is empty when unset', () => {
    expect(confirmationRequiredAccounts(env({})).size).toBe(0)
  })

  it('does not share a memo with CONFIRMATION_TESTERS', () => {
    // The same raw value in both settings: a shared memo would warn for only one of them.
    const raw = `not-a-pubkey ${A}`
    const e = env({ CONFIRMATION_TESTERS: raw, CONFIRMATION_REQUIRED: raw })
    expect([...confirmationTesters(e)]).toEqual([A])
    expect([...confirmationRequiredAccounts(e)]).toEqual([A])
    const warnings = vi.mocked(console.warn).mock.calls.map((call) => String(call[0]))
    expect(warnings).toHaveLength(2)
    expect(warnings.filter((w) => w.startsWith('CONFIRMATION_TESTERS '))).toHaveLength(1)
    expect(warnings.filter((w) => w.startsWith('CONFIRMATION_REQUIRED '))).toHaveLength(1)
  })

  it('the CONFIRMATION_TESTERS warning is unchanged', () => {
    confirmationTesters(env({ CONFIRMATION_TESTERS: `warn-text-check ${A}` }))
    expect(console.warn).toHaveBeenCalledWith(
      'CONFIRMATION_TESTERS has 1 entries that are not 64-character hex pubkeys (npub is not accepted); ignoring them',
    )
  })
})
