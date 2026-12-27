import { describe, expect, it, vi } from 'vitest'
import { nip19 } from 'nostr-tools'
import worker from './index'
import { hexToNpub } from './utils/npub'

const key = '11'.repeat(32)
const tools = { nip19 }

// Execute the delivered browser functions with a synthetic Step 1 and clipboard.
async function page(load = async () => tools) {
  const html = await (await worker.fetch(new Request('https://verifier.divine.video/'), {} as never)).text()
  const start = html.indexOf('function proofPostKey()')
  const end = html.indexOf('async function activateSigner(', start)
  expect(start).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(start)
  const accountSetter = html.slice(html.indexOf('function setAccountInputValue(value)'), html.indexOf('function inferLoginQueryPubkey(params)'))
  const proofInputs = html.slice(html.indexOf('function updateProofInputs()'), html.indexOf('function tryMakeUrl(input)'))
  const panel = { hidden: true }
  const text = { value: '', select: vi.fn() }
  const account = { value: key }
  const platform = { value: 'tiktok' }
  const invite = { checked: true }
  const fields: Record<string, unknown> = {
    'proof-post': panel,
    'proof-post-text': text,
    'verify-pubkey-input': account,
    'proof-platform-select': platform,
    'proof-invite': invite,
    'proof-identity-input': {},
    'proof-label': {},
    'proof-proof-input': {},
    'proof-helper': {},
  }
  for (const id of [...Object.keys(fields), 'copy-proof-post']) expect(html).toContain('id="' + id + '"')
  expect(html).toContain("getElementById('copy-proof-post').addEventListener('click', copyProofPost)")
  const writeText = vi.fn()
  const create = new Function('document', 'navigator', 'loadNostrTools', 'setStatus', 'clearStatus', 'signerPubkeyHex',
    'activeSigner', 'activeSignerSource', html.slice(start, end) + accountSetter + proofInputs + '\nreturn {updateProofPost, copyProofPost, setAccountInputValue, updateProofInputs}')
  const bind = (signedIn = true) => create(
    { getElementById: (id: string) => fields[id] }, { clipboard: { writeText } }, load,
    vi.fn(), vi.fn(), key, signedIn ? {} : null, signedIn ? 'browser' : null,
  )
  return { panel, account, platform, invite, text, writeText, bind }
}

describe('Suggested proof post', () => {
  it('copies only on request and retains a standalone key without the invitation', async () => {
    const h = await page()
    const { updateProofPost, copyProofPost } = h.bind()
    await updateProofPost()
    const npub = hexToNpub(key)
    const statement = 'My Divine public key is ' + npub
    const post = "I'm on Divine, bringing back six-second loops made by real people.\n\nhttps://divine.video/profile/" + npub + '\n\n' + statement
    expect(h.panel.hidden).toBe(false)
    expect(h.text.value).toBe(post)
    expect(h.writeText).not.toHaveBeenCalled()
    await copyProofPost()
    expect(h.writeText).toHaveBeenCalledWith(post)
    h.invite.checked = false
    await updateProofPost()
    expect(h.text.value).toBe(statement)
    h.writeText.mockRejectedValueOnce(new Error('clipboard unavailable'))
    await copyProofPost()
    expect(h.text.select).toHaveBeenCalled()
  })

  it('ignores a URL hint alone and suppresses previews for sign-in-only accounts', async () => {
    const h = await page()
    await h.bind(false).updateProofPost()
    expect(h.text.value).toBe('')
    const signed = h.bind()
    await signed.updateProofPost()
    expect(h.panel.hidden).toBe(false)
    h.platform.value = 'instagram'
    // A returning sign-in sets the platform and updates inputs without firing change.
    signed.updateProofInputs()
    await signed.copyProofPost()
    expect(h.panel.hidden).toBe(true)
    expect(h.text.value).toBe('')
    expect(h.writeText).not.toHaveBeenCalled()
  })

  it('clears an existing preview when a signer supplies a different account at sign-in start', async () => {
    const h = await page()
    const signed = h.bind()
    await signed.updateProofPost()
    expect(h.panel.hidden).toBe(false)
    signed.setAccountInputValue('22'.repeat(32))
    expect(h.panel.hidden).toBe(true)
    expect(h.text.value).toBe('')
    await signed.copyProofPost()
    expect(h.writeText).not.toHaveBeenCalled()
  })

  it('drops a pending preview if the selected account changes', async () => {
    const h = await page()
    const pending = h.bind().updateProofPost()
    h.account.value = '22'.repeat(32)
    await pending
    expect(h.text.value).toBe('')
    expect(h.panel.hidden).toBe(true)
  })

  it('allows manual verification if the browser module fails', async () => {
    const h = await page(async () => { throw new Error('offline') })
    await h.bind().updateProofPost()
    expect(h.panel.hidden).toBe(true)
  })
})
