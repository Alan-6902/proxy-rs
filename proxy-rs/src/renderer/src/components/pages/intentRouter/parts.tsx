import { Card } from '../../ui'

export function Section({
  title,
  help,
  actions,
  children
}: {
  title: string
  help?: string
  actions?: React.ReactNode
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <Card variant="glass-strong" className="space-y-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="font-semibold">{title}</h2>
          {help && <p className="mt-0.5 text-xs text-muted-foreground">{help}</p>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </Card>
  )
}
