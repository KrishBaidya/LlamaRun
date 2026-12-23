import { useEffect, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { ArrowLeft, BadgeCheck, BookOpen, Download, ExternalLink, LoaderCircle, RefreshCw } from 'lucide-react'
import type { McpDirectoryServer, McpServerConfig } from '@shared/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Markdown } from '@/components/markdown'
import { Skeleton } from '@/components/ui/skeleton'
import { api } from '@/hooks/use-llamarun'
import { errorMessage } from '@/lib/utils'
import { Page } from '../components'
import { McpConfigDialog } from '../McpConfigDialog'
import { toast } from 'sonner'

/** The server's README in the app's own theme; it grows with its content and the page scrolls. */
function ReadmeViewer({ id, repositoryUrl }: { id: string; repositoryUrl?: string }) {
  const [readme, setReadme] = useState<string | null | undefined>(undefined)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    setReadme(undefined)
    api.mcp
      .readme(id)
      .then(setReadme)
      .catch(() => setReadme(null))
  }, [id, attempt])

  if (readme === undefined) {
    return (
      <Card className="flex-row items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
        <LoaderCircle className="size-4 animate-spin" /> Loading README…
      </Card>
    )
  }
  if (readme === null) {
    return (
      <Card className="flex flex-col items-center justify-center gap-3 py-10 text-sm text-muted-foreground">
        Couldn’t load the README.
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => setAttempt((a) => a + 1)}>
            <RefreshCw /> Try again
          </Button>
          {repositoryUrl && (
            <Button variant="outline" size="sm" onClick={() => void api.app.openExternal(repositoryUrl)}>
              <ExternalLink /> Open the repository
            </Button>
          )}
        </div>
      </Card>
    )
  }
  return (
    <Card className="px-7 py-6">
      <Markdown text={readme} />
    </Card>
  )
}

export function McpServerDetailsPage() {
  const { id = '' } = useParams()
  const location = useLocation()
  const navigate = useNavigate()
  const [server, setServer] = useState<McpDirectoryServer | null>((location.state as McpDirectoryServer) ?? null)
  const [error, setError] = useState<string | null>(null)
  const [config, setConfig] = useState<McpServerConfig | null>(null)

  useEffect(() => {
    if (server) return
    api.mcp
      .directoryServer(id)
      .then(setServer)
      .catch((err) => setError(errorMessage(err)))
  }, [id, server])

  const install = async (): Promise<void> => {
    if (!server) return
    try {
      setConfig(await api.mcp.configFromDirectory(server))
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }

  return (
    <Page>
      <Button variant="ghost" className="w-fit" onClick={() => void (history.state?.idx > 0 ? navigate(-1) : navigate('/mcp?tab=available'))}>
        <ArrowLeft /> Back
      </Button>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {!server && !error ? (
        <Skeleton className="h-40 w-full rounded-xl" />
      ) : (
        server && (
          <>
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0 flex-1 space-y-2">
                <h1 className="flex items-center gap-2 text-2xl font-semibold">
                  {server.name} {server.verified && <BadgeCheck className="size-5 text-primary" />}
                </h1>
                <p className="text-muted-foreground" data-selectable>
                  {server.longDescription || server.description}
                </p>
                <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                  {(server.author || server.submittedBy) && <span>by {server.author || server.submittedBy}</span>}
                  {server.category && <Badge variant="outline">{server.category}</Badge>}
                  {server.requiresAuth && <Badge variant="secondary">Requires API key</Badge>}
                  {server.tags?.map((t) => (
                    <Badge key={t} variant="secondary">
                      {t}
                    </Badge>
                  ))}
                </div>
              </div>
              <div className="flex flex-col gap-2">
                <Button onClick={() => void install()}>
                  <Download /> Install
                </Button>
                {server.repositoryUrl && (
                  <Button variant="outline" onClick={() => void api.app.openExternal(server.repositoryUrl!)}>
                    <ExternalLink /> Repository
                  </Button>
                )}
                {server.documentationUrl && (
                  <Button variant="outline" onClick={() => void api.app.openExternal(server.documentationUrl!)}>
                    <BookOpen /> Docs
                  </Button>
                )}
              </div>
            </div>
            <ReadmeViewer id={server.id} repositoryUrl={server.repositoryUrl} />
          </>
        )
      )}
      <McpConfigDialog
        config={config}
        open={!!config}
        onOpenChange={(o) => !o && setConfig(null)}
        onSaved={() => void navigate('/mcp')}
      />
    </Page>
  )
}
