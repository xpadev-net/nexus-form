import { createFileRoute } from "@tanstack/react-router";
import { SignInPage } from "@/components/auth/signin-page";
import { sanitizeAuthRedirect } from "@/lib/auth-redirect";

export const Route = createFileRoute("/login")({
  component: SignInPage,
  // The router merges this result over the raw search, so an unsafe value has to
  // be overwritten with an explicit undefined instead of being omitted.
  validateSearch: (search): { redirect?: string } => ({
    redirect: sanitizeAuthRedirect(search.redirect),
  }),
});
