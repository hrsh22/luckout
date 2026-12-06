// The commit this deployment was built from, so CI can tell when the web it asked Vercel for is live (ci.yml's web job).
export const dynamic = "force-static"

export function GET() {
  return Response.json({ commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null })
}
