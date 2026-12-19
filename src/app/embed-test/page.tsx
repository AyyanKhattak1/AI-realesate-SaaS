import type { Metadata } from 'next';
import EmbedTestPage from './EmbedTestPage.tsx';

export const metadata: Metadata = {
  title: 'UqabAI — Property Assistant Demo',
  description: 'Preview the tenant-specific UqabAI property assistant in a real estate website.',
};

export default function Page() {
  return <EmbedTestPage />;
}
