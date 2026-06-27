'use client';

import './globals.css';

export default function Home(): JSX.Element {
  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '2rem',
      }}
    >
      <div style={{ textAlign: 'center' }}>
        <h1>Agent Console</h1>
        <p>Phase 0 scaffold complete. WebSocket integration coming next.</p>
      </div>
    </main>
  );
}
