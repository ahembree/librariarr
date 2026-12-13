"use client";

import Link from "next/link";
import { EyeOff, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { mediaUserUrl } from "@/lib/media/user-url";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { DotSeparated } from "@/components/dot-separated";
import { UserAvatar, seerrAvatarUrl } from "@/components/user-avatar";
import {
  SeerrRequestsBrowser,
  pctTone,
  seerrRequestCounts,
  useSeerrUserRequests,
} from "@/components/seerr-user-requests";

interface Props {
  userKey: string | null;
  open: boolean;
  onClose: () => void;
}

export function SeerrUserRequestsDialog({ userKey, open, onClose }: Props) {
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
        {userKey ? (
          <DialogBody key={userKey} userKey={userKey} onClose={onClose} />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function DialogBody({ userKey, onClose }: { userKey: string; onClose: () => void }) {
  const { data, loading, error } = useSeerrUserRequests(userKey);
  const counts = seerrRequestCounts(data);

  const displayName = data?.user?.seerrUsername ?? userKey;
  const userHref = data?.user?.mediaUsername ? mediaUserUrl(data.user.mediaUsername) : null;
  const unlinked = counts.total > 0 && !!data && !data.requests.some((r) => r.watch.correlatable);
  const summary = data
    ? [
        `${counts.total} ${counts.total === 1 ? "request" : "requests"}`,
        `${counts.movies} ${counts.movies === 1 ? "movie" : "movies"}`,
        `${counts.series} series`,
      ]
    : [];

  return (
    <>
      <DialogHeader className="border-b border-border px-5 pt-5 pb-4 pr-12 text-left">
        <div className="flex min-w-0 items-start gap-3">
          <UserAvatar name={displayName} src={seerrAvatarUrl(userKey, data?.user?.avatar)} size="lg" />
          <div className="min-w-0 flex-1">
            <p className="eyebrow">Seerr Requests</p>
            <DialogTitle className="truncate font-display text-lg font-semibold leading-tight tracking-tight">
              {displayName}
            </DialogTitle>
            <DialogDescription className="sr-only">
              Seerr request history for {displayName}.
            </DialogDescription>
            {loading ? (
              <p className="mt-1 font-mono text-[10.5px] text-faint">loading…</p>
            ) : data ? (
              <DotSeparated className="mt-1 font-mono text-[10.5px] text-faint">
                {summary.map((part) => (
                  <span key={part}>{part}</span>
                ))}
                {counts.watchedPct != null && (
                  <span>
                    <span className={pctTone(counts.watchedPct)}>{counts.watchedPct}%</span> watched
                  </span>
                )}
                {unlinked && (
                  <span className="inline-flex items-center gap-1">
                    <EyeOff className="h-3 w-3" />
                    no linked media-server account
                  </span>
                )}
              </DotSeparated>
            ) : null}
          </div>
          {userHref && (
            <Button variant="outline" size="sm" asChild className="shrink-0">
              <Link href={userHref} onClick={onClose}>
                <UserRound />
                Open User
              </Link>
            </Button>
          )}
        </div>
      </DialogHeader>

      <SeerrRequestsBrowser
        data={data}
        loading={loading}
        error={error}
        counts={counts}
        onNavigate={onClose}
        toolbarClassName="border-b border-border px-5 py-3"
        listClassName="min-h-0 flex-1 overflow-y-auto px-3 py-3"
      />
    </>
  );
}
