interface AdminLoginPageProps {
  searchParams: Promise<{ requested?: string; error?: string }>;
}

export const instant = false;

export default async function AdminLoginPage({ searchParams }: AdminLoginPageProps) {
  const params = await searchParams;
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-6 py-12">
      <h1 className="text-2xl font-semibold">UqabAI operator sign in</h1>
      <p className="mt-2 text-sm text-neutral-600">Access is limited to invited UqabAI operators.</p>
      {params.requested === '1' && <p role="status" className="mt-4 text-sm">If your account is authorized, a sign-in link may be sent shortly.</p>}
      {params.error === '1' && <p role="alert" className="mt-4 text-sm">Sign in could not be completed. Please try again.</p>}
      <form action="/api/admin/auth/sign-in" method="post" className="mt-6 flex flex-col gap-4">
        <label htmlFor="operator-email" className="text-sm font-medium">Work email</label>
        <input
          id="operator-email"
          name="email"
          type="email"
          autoComplete="email"
          required
          maxLength={254}
          className="rounded-lg border border-neutral-300 px-3 py-2 outline-offset-2 focus:outline focus:outline-2"
        />
        <button type="submit" className="min-h-11 rounded-lg bg-neutral-900 px-4 py-2 font-medium text-white">
          Email me a sign-in link
        </button>
      </form>
    </main>
  );
}
