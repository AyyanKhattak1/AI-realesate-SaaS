import { redirect } from 'next/navigation';
import { connection } from 'next/server';
import { requireOperator } from '../../lib/security/operator-auth.ts';
import { getDemoAgencyDatabaseConfig } from '../../lib/env.ts';
import { getSafeZohoStatus } from '../../lib/integrations/zoho/zoho-storage.ts';

export const instant = false;

export default async function AdminPage() {
  await connection();
  const authorization = await requireOperator();
  if (!authorization.authorized) {
    if (authorization.reason === 'unavailable') {
      return <main className="mx-auto max-w-3xl p-8">Internal operator access is not available right now.</main>;
    }
    redirect('/admin/login');
  }

  const dbConfig = getDemoAgencyDatabaseConfig();
  const zohoStatus = dbConfig ? await getSafeZohoStatus(dbConfig) : null;

  return (
    <main className="mx-auto max-w-3xl p-8">
      <header className="flex items-start justify-between gap-4 border-b border-neutral-200 pb-5">
        <div>
          <h1 className="text-2xl font-semibold">UqabAI internal settings</h1>
          <p className="mt-1 text-sm text-neutral-600">Signed in as {authorization.operator.email ?? 'operator'}.</p>
        </div>
        <form action="/api/admin/auth/sign-out" method="post">
          <button type="submit" className="min-h-11 rounded-lg border border-neutral-300 px-4 py-2">Sign out</button>
        </form>
      </header>

      <section className="mt-8 rounded-xl border border-neutral-200 p-6">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-medium">Zoho CRM Integration (Demo Agency)</h2>
            <p className="mt-1 text-sm text-neutral-600">
              {zohoStatus?.connected
                ? `Connected to ${zohoStatus.companyName ?? 'Zoho Organization'} (${zohoStatus.dataCenter ?? '.com'})`
                : 'Connect the Demo Agency to Zoho CRM for real estate lead synchronization.'}
            </p>
          </div>
          <div>
            {zohoStatus?.connected ? (
              <form action="/api/admin/integrations/zoho/disconnect" method="post">
                <button
                  type="submit"
                  className="min-h-10 rounded-lg border border-red-300 px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-50"
                >
                  Disconnect
                </button>
              </form>
            ) : (
              <a
                href="/api/admin/integrations/zoho/authorize"
                className="inline-flex min-h-10 items-center rounded-lg bg-neutral-900 px-4 py-2 text-sm font-medium text-white hover:bg-neutral-800"
              >
                Connect Zoho CRM
              </a>
            )}
          </div>
        </div>

        {zohoStatus?.connected && (
          <div className="mt-4 border-t border-neutral-100 pt-3 text-xs text-neutral-500">
            <span>Org ID: {zohoStatus.orgId ?? '—'}</span>
            <span className="mx-2">•</span>
            <span>API Domain: {zohoStatus.apiDomain ?? 'https://www.zohoapis.com'}</span>
          </div>
        )}
      </section>
    </main>
  );
}
