import { type ActiveProfile, resolveActiveProfile } from './bindings.js'
import { type ClaimOptions, claimHolder, readClaim, releaseClaim, tryClaim } from './claims.js'
import type { ResolveIntent } from './client.js'
import { describeError, SkaileError } from './errors.js'

export type ProfileSelectorOptions = {
  cwd: string
  home?: string
  env?: NodeJS.ProcessEnv
  profileOverride?: string
  harnessKind?: string
  /** The MCP server's pid (the claim holder) and its parent harness. */
  pid?: number
  ppid?: number
  /** Replaced in tests. */
  isAlive?: (pid: number) => boolean
}

export type Selection = {
  profile: string
  source: ActiveProfile['source']
  /** Present for a pool: another member can be tried after `in_use`. */
  pool?: string[]
}

/**
 * Picks the connection profile for one MCP server (one harness session) and keeps its local
 * claim. Precedence: `--profile` > `SKAILE_PROFILE` pin > the folder's pool > its single binding
 * (see resolveActiveProfile). From a pool it claims the first member no live session on this
 * machine holds and Skaile has not just refused as `in_use`, and keeps it for its lifetime.
 */
export class ProfileSelector {
  private held: string | null = null
  /** Pool members Skaile refused as `in_use` during the current connect. */
  private readonly refused = new Set<string>()
  private lastPool: string[] | undefined

  constructor(private readonly options: ProfileSelectorOptions) {}

  private claimOptions(): ClaimOptions {
    return {
      home: this.options.home,
      pid: this.options.pid,
      ppid: this.options.ppid,
      cwd: this.options.cwd,
      isAlive: this.options.isAlive,
    }
  }

  /** The profile this session holds a claim on, if any. */
  heldProfile(): string | null {
    return this.held
  }

  async select(intent: ResolveIntent): Promise<Selection | null> {
    const active = await resolveActiveProfile(this.options.cwd, this.options.home, {
      profileOverride: this.options.profileOverride,
      harnessKind: this.options.harnessKind,
      env: this.options.env,
    })
    if (!active) {
      this.release()
      return null
    }
    if (intent === 'connect' || intent === 'takeover') {
      this.refused.clear()
    }
    if (!active.pool) {
      this.lastPool = undefined
      if (intent !== 'peek') {
        this.hold(active.profile, intent === 'takeover')
      }
      return { profile: active.profile, source: active.source }
    }
    this.lastPool = active.pool
    return { profile: this.pickFromPool(active.pool, intent), source: 'pool', pool: active.pool }
  }

  private pickFromPool(pool: string[], intent: ResolveIntent): string {
    const opts = this.claimOptions()
    if (intent !== 'peek' && this.held && readClaim(this.held, this.options.home)?.pid !== (opts.pid ?? process.pid)) {
      // Another session took this profile over (`replaced`): it is no longer this session's to keep.
      this.held = null
    }
    if (this.held && pool.includes(this.held) && !this.refused.has(this.held)) {
      if (intent !== 'peek') {
        this.hold(this.held, intent === 'takeover')
      }
      return this.held
    }
    const candidates = pool.filter((p) => !this.refused.has(p))
    if (intent === 'peek') {
      return candidates.find((p) => claimHolder(p, opts) === null) ?? this.held ?? (pool[0] as string)
    }
    for (const profile of candidates) {
      if (tryClaim(profile, opts)) {
        this.switchTo(profile)
        return profile
      }
    }
    if (intent === 'takeover' && pool[0]) {
      // Every member is held: /skaile:skaile reconnect takes the first one over, as it would a single binding.
      tryClaim(pool[0], { ...opts, force: true })
      this.switchTo(pool[0])
      return pool[0]
    }
    throw new SkaileError('in_use', describeError('in_use', this.describeBusyPool(pool)))
  }

  private describeBusyPool(pool: string[]): string {
    const opts = this.claimOptions()
    const parts = pool.map((p) => {
      if (this.refused.has(p)) return `${p} (connected elsewhere)`
      const holder = claimHolder(p, opts)
      return holder ? `${p} (session pid ${holder.ppid ?? holder.pid}${holder.cwd ? ` in ${holder.cwd}` : ''})` : p
    })
    return `every profile in this folder’s pool is held by another session: ${parts.join(', ')}. Add a profile to the pool to connect more sessions at once.`
  }

  private hold(profile: string, force: boolean): void {
    // A claim on another profile (the folder was rebound) is no longer this session's.
    if (this.held && this.held !== profile) {
      this.release()
    }
    // Best effort for a single profile: Skaile's `in_use` stays the authority.
    if (tryClaim(profile, { ...this.claimOptions(), force })) {
      this.switchTo(profile)
    }
  }

  private switchTo(profile: string): void {
    if (this.held && this.held !== profile) {
      releaseClaim(this.held, { home: this.options.home, pid: this.options.pid })
    }
    this.held = profile
  }

  /**
   * Skaile refused `profile` as `in_use`. Returns true when another pool member is left to try;
   * the refused one is released and skipped until the next fresh connect.
   */
  onInUse(profile: string): boolean {
    if (!this.lastPool?.includes(profile)) {
      return false
    }
    this.refused.add(profile)
    if (this.held === profile) {
      releaseClaim(profile, { home: this.options.home, pid: this.options.pid })
      this.held = null
    }
    return this.lastPool.some((p) => !this.refused.has(p))
  }

  /** Drops this session's claim (MCP server shutdown, or the folder became unbound). */
  release(): void {
    if (this.held) {
      releaseClaim(this.held, { home: this.options.home, pid: this.options.pid })
      this.held = null
    }
  }
}
