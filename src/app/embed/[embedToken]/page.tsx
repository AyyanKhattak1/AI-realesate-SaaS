import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { ChatWidget } from '../../../components/widget/ChatWidget.tsx';
import { embedTokenSchema } from '../../../lib/validation/api.ts';

async function TenantEmbed({ params }: { params: Promise<{ embedToken: string }> }) {
  const { embedToken } = await params;
  const token = embedTokenSchema.safeParse(embedToken);
  if (!token.success) notFound();

  return (
    <>
      <style>{'html,body{margin:0!important;background:transparent!important;overflow:hidden!important}'}</style>
      <ChatWidget embedToken={token.data} embedded />
    </>
  );
}

export default function TenantEmbedPage({ params }: { params: Promise<{ embedToken: string }> }) {
  return <Suspense fallback={<main aria-live="polite">Loading property assistant…</main>}><TenantEmbed params={params} /></Suspense>;
}
