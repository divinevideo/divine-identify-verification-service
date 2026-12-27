import { Hono } from 'hono'
import type { Bindings } from '../types'
import { getDeploymentPlatforms } from '../platforms/registry'
import { confirmationGate } from '../oauth/confirmation-gate'
import { FIXED_SIGNIN_LIFETIME_DAYS } from '../oauth/signin-lifetime'

const platforms = new Hono<{ Bindings: Bindings }>()

platforms.get('/', (c) => {
  // Checked without the sandbox-review cookie on purpose: the app and the
  // other clients that call /platforms never hold it, so this is the
  // state everyone gets. Off until TIKTOK_OAUTH_ENABLED is "true" and the
  // key, secret and redirect base are set. Production keeps the flag
  // "false" until its credentials pass an end-to-end check (#39).
  return c.json({ platforms: getDeploymentPlatforms(c.env, {
    signinLifetimeDays: FIXED_SIGNIN_LIFETIME_DAYS,
    signinRequires: confirmationGate(c.env) === 'on' ? 'confirmation' : undefined,
  }) })
})

export default platforms
