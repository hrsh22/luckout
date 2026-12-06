/** Where this browser keeps the session's name (lib/session.tsx). */
export const STORAGE = "luckout.session"

/**
 * Runs before the first paint (app/layout.tsx): marks <html> `data-signed-in` when this browser holds a session that
 * hasn't run out, so the nav keeps the balance and account's places while Privy loads instead of popping them in.
 * Only a hint for the layout: who is signed in is still Privy's and the server's to say.
 */
export const signedInHint = `try{var s=JSON.parse(localStorage.getItem(${
  JSON.stringify(STORAGE)
})||"null");if(s&&s.expiresAt>Date.now())document.documentElement.dataset.signedIn=""}catch(e){}`

/** Keeps the hint true after signing in or out in this page. */
export const markSignedIn = (on: boolean) => {
  if (on) document.documentElement.dataset.signedIn = ""
  else delete document.documentElement.dataset.signedIn
}
