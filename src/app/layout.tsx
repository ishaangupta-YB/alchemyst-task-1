export const metadata = {
  title: 'Agent Console',
  description: 'Real-time console for the mock AI agent backend',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}): JSX.Element {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
