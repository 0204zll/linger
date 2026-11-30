export function SettingsPageHeading({ title }: { title: string }) {
  return (
    <header>
      <h1 className="text-2xl text-foreground">{title}</h1>
    </header>
  );
}
