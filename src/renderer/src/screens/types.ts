// ACCOUNT has no nav button: the meter at the bottom of the sidebar opens it.
export type Screen =
  | 'chat'
  | 'orchestrate'
  | 'inbox'
  | 'agents'
  | 'mascots'
  | 'achievements'
  | 'logins'
  | 'account'

// Set by a screen with unsaved changes. It runs `proceed` itself once leaving is fine.
export type LeaveGuard = (proceed: () => void) => void
