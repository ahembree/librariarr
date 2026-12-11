"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import { usePlexOAuth } from "@/hooks/use-plex-oauth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { AlertCircle, RotateCcw, Loader2, LogIn } from "lucide-react";
import { Logo } from "@/components/logo";
import { InlineError } from "@/components/inline-error";
import { LoadingButton } from "@/components/loading-button";
import { newPasswordProblem } from "@/lib/auth/password-rules";
import { SERVER_TYPE_STYLES } from "@/lib/server-styles";

const SSO_ERROR_MESSAGES: Record<string, string> = {
  sso_not_configured: "SSO is not configured.",
  missing_params: "SSO provider returned an incomplete response.",
  state_mismatch: "SSO request expired or was tampered with. Please try again.",
  token_exchange_failed: "Failed to verify your identity with the SSO provider.",
  not_linked: "Your SSO account is not linked to a Librariarr user. Ask an administrator to link it. (If you recently changed the configured SSO issuer, the previous link no longer applies — re-link from Settings.)",
  missing_user_header: "Forward-auth proxy did not provide a user identity header.",
  untrusted_proxy: "Forward-auth sign-in must come through the configured reverse proxy: the proxy secret header was missing or wrong.",
  forward_auth_unconfigured: "Forward-auth sign-in is turned off until FORWARD_AUTH_SECRET is set on the Librariarr container and your proxy sends it as the X-Librariarr-Proxy-Secret header. Sign in another way, or see the SSO documentation.",
  csrf_blocked: "SSO login can only be initiated from the Librariarr login page. Open the login page directly and click Sign in with SSO.",
};

export default function LoginPage() {
  const router = useRouter();
  const [localAuthEnabled, setLocalAuthEnabled] = useState(false);
  const [plexLoginEnabled, setPlexLoginEnabled] = useState(true);
  const [ssoEnabled, setSsoEnabled] = useState(false);
  const [ssoMode, setSsoMode] = useState<"OIDC" | "FORWARD_AUTH">("OIDC");
  // SSO is on but cannot be offered, and nothing else can be either: the
  // server says why, so the admin learns what to fix from this page.
  const [ssoUnavailable, setSsoUnavailable] = useState<string | null>(null);
  const [ssoError] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    const code = new URLSearchParams(window.location.search).get("sso_error");
    if (!code) return null;
    // Own keys only: `__proto__` or `constructor` in a crafted link would read
    // an object off the prototype, which React cannot render.
    return Object.hasOwn(SSO_ERROR_MESSAGES, code) ? SSO_ERROR_MESSAGES[code] : "SSO login failed.";
  });
  // After a restore that left credentials out (a backup whose credentials
  // another install's key encrypted): how many, from the link the restore sent
  // the browser to. Only ever a count.
  const [credentialsNotRestored] = useState<number>(() => {
    if (typeof window === "undefined") return 0;
    const count = Number(new URLSearchParams(window.location.search).get("credentials_not_restored"));
    return Number.isInteger(count) && count > 0 && count < 1000 ? count : 0;
  });
  const [localUsername, setLocalUsername] = useState("");
  const [localPassword, setLocalPassword] = useState("");
  const [localLoading, setLocalLoading] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [showSetupForm, setShowSetupForm] = useState(false);
  const [setupUsername, setSetupUsername] = useState("");
  const [setupPassword, setSetupPassword] = useState("");
  const [setupConfirmPassword, setSetupConfirmPassword] = useState("");
  const [setupLoading, setSetupLoading] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [checkingSetup, setCheckingSetup] = useState(true);
  const [showRestoreFlow, setShowRestoreFlow] = useState(false);
  const [backupFiles, setBackupFiles] = useState<{ filename: string; createdAt: string; size: number; tables?: Record<string, number>; encrypted?: boolean; configOnly?: boolean; credentialsEncrypted?: boolean; credentialsRestorable?: boolean }[]>([]);
  const [selectedBackup, setSelectedBackup] = useState<string>("");
  const [restorePassphrase, setRestorePassphrase] = useState("");
  const [loadingBackups, setLoadingBackups] = useState(false);
  const [restoreLoading, setRestoreLoading] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreProgress, setRestoreProgress] = useState<string | null>(null);

  // Where a sign-in goes next: the dashboard with a server, onboarding
  // without. The sign-in routes answer `hasServers`; this used to ask
  // `/api/servers` (every server with its libraries' item counts and latest
  // sync job) after signing in just to count them. Anything but `true` reads
  // as none, as a failed `/api/servers` read did.
  const completeAuth = useCallback((hasServers: unknown) => {
    router.push(hasServers === true ? "/" : "/onboarding");
  }, [router]);

  const { startAuth: handlePlexLogin, cancel: cancelPlexAuth, isLoading: plexLoading, error: plexError, authUrl } = usePlexOAuth({
    onSuccess: async (authToken) => {
      const res = await fetch("/api/auth/plex/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ authToken }),
      });
      const result = await res.json();
      if (result.authenticated) {
        completeAuth(result.hasServers);
      } else if (result.error) {
        throw new Error(result.error);
      }
    },
  });

  // On mount: check setup state
  useEffect(() => {
    let cancelled = false;

    async function checkSetup() {
      try {
        const res = await fetch("/api/auth/check-setup");
        const data = await res.json();

        if (cancelled) return;

        setSetupRequired(data.setupRequired ?? false);
        setLocalAuthEnabled(data.localAuthEnabled);
        setPlexLoginEnabled(data.plexLoginEnabled ?? true);
        setSsoEnabled(Boolean(data.ssoEnabled));
        setSsoUnavailable(typeof data.ssoUnavailable === "string" ? data.ssoUnavailable : null);
        if (data.ssoMode === "FORWARD_AUTH") setSsoMode("FORWARD_AUTH");
      } catch {
        // If check fails, just show Plex login
      } finally {
        if (!cancelled) setCheckingSetup(false);
      }
    }

    checkSetup();
    return () => {
      cancelled = true;
    };
  }, [router]);



  const handleLocalLogin = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    setLocalError(null);
    setLocalLoading(true);

    try {
      const res = await fetch("/api/auth/local/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: localUsername, password: localPassword }),
      });
      const data = await res.json();

      if (!res.ok) {
        setLocalError(data.error || "Login failed");
        setLocalLoading(false);
        return;
      }

      completeAuth(data.hasServers);
    } catch {
      setLocalError("Login failed. Please try again.");
      setLocalLoading(false);
    }
  };

  const handleSetup = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    setSetupError(null);

    if (setupUsername.trim().length < 3) {
      setSetupError("Username must be at least 3 characters");
      return;
    }

    const passwordProblem = newPasswordProblem(setupPassword);
    if (passwordProblem) {
      setSetupError(passwordProblem);
      return;
    }

    if (setupPassword !== setupConfirmPassword) {
      setSetupError("Passwords do not match");
      return;
    }

    setSetupLoading(true);
    try {
      const res = await fetch("/api/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: setupUsername.trim(), password: setupPassword }),
      });

      const data = await res.json();

      if (!res.ok) {
        setSetupError(data.error || "Setup failed");
        setSetupLoading(false);
        return;
      }

      router.push("/onboarding");
    } catch {
      setSetupError("Setup failed. Please try again.");
      setSetupLoading(false);
    }
  };

  const handleShowRestore = async () => {
    setShowRestoreFlow(true);
    setRestoreError(null);
    setLoadingBackups(true);
    try {
      const res = await fetch("/api/backup/list-setup");
      const data = await res.json();
      if (!res.ok) {
        setRestoreError(data.error || "Failed to load backups");
        setBackupFiles([]);
      } else {
        setBackupFiles(data.backups || []);
        if (data.backups?.length > 0) {
          setSelectedBackup(data.backups[0].filename);
        }
      }
    } catch {
      setRestoreError("Failed to load backups");
    } finally {
      setLoadingBackups(false);
    }
  };

  const selectedBackupFile = backupFiles.find((b) => b.filename === selectedBackup);
  const selectedBackupEncrypted = selectedBackupFile?.encrypted;
  // Written without a password on an install with another encryption key: its credentials cannot be read here.
  const selectedBackupCredentialsLost =
    selectedBackupFile?.credentialsEncrypted === true && selectedBackupFile.credentialsRestorable === false;

  const handleRestore = async () => {
    if (!selectedBackup) return;
    if (selectedBackupEncrypted && !restorePassphrase) {
      setRestoreError("Passphrase is required for encrypted backups");
      return;
    }
    setRestoreLoading(true);
    setRestoreError(null);
    setRestoreProgress(null);
    try {
      const body: Record<string, string> = { filename: selectedBackup };
      if (restorePassphrase) body.passphrase = restorePassphrase;
      const res = await fetch("/api/backup/restore-setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      // A refusal — the rate limit, setup already done, an invalid body — is
      // plain JSON sent before any stream opens. Read as the stream it is not,
      // its one line had no `type` and the server's reason became "Restore
      // failed".
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setRestoreError(data?.error || "Restore failed");
        setRestoreLoading(false);
        return;
      }
      if (!res.body) {
        setRestoreError("Restore failed");
        setRestoreLoading(false);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let lastError: string | null = null;
      let completed = false;
      let notRestored = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const event = JSON.parse(line);
            if (event.type === "progress") {
              setRestoreProgress(event.message);
            } else if (event.type === "complete") {
              completed = true;
              if (typeof event.credentialsNotRestored === "number") notRestored = event.credentialsNotRestored;
            } else if (event.type === "error") {
              lastError = event.message;
            }
          } catch { /* ignore malformed lines */ }
        }
      }

      if (completed) {
        // The login page says so when the backup's credentials could not be restored.
        window.location.href = notRestored > 0 ? `/login?credentials_not_restored=${notRestored}` : "/login";
      } else {
        setRestoreError(lastError || "Restore failed");
        setRestoreLoading(false);
      }
    } catch {
      setRestoreError("Restore failed. Please try again.");
      setRestoreLoading(false);
    }
  };

  if (checkingSetup) {
    return (
      <div className="flex min-h-dvh items-center justify-center auth-backdrop">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  return (
    <div className="flex min-h-dvh items-center justify-center auth-backdrop p-4">
      <Card className="w-full max-w-105 glass animate-fade-in-up">
        <CardHeader className="text-center">
          <div className="mx-auto mb-4 flex h-24 w-24 items-center justify-center rounded-full bg-primary/10 animate-logo-glow">
            <Logo size={96} />
          </div>
          <CardTitle className="text-2xl/8 sm:text-3xl/9 font-display tracking-tight">Welcome to Librariarr</CardTitle>
          <CardDescription>
            Manage and monitor your media libraries across Plex, Jellyfin, and
            Emby
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Plex login button — hidden when admin has disabled Plex login.
              Always shown during initial setup (setupRequired) so the first
              user can be created via Plex regardless of the toggle. */}
          {(plexLoginEnabled || setupRequired) && (
            <>
              <div className="space-y-2">
                <Button
                  onClick={handlePlexLogin}
                  disabled={plexLoading}
                  variant="ghost"
                  className={`w-full cursor-pointer ${SERVER_TYPE_STYLES.PLEX.signInButton}`}
                  size="lg"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="currentColor"
                    className="mr-2 h-5 w-5 shrink-0"
                    aria-hidden="true"
                  >
                    <path d="M3.987 8.409c-.96 0-1.587.28-2.12.933v-.72H0v8.88s.038.018.127.037c.138.03.821.187 1.331-.249.441-.377.542-.814.542-1.318v-1.283c.533.573 1.147.813 2 .813 1.84 0 3.253-1.493 3.253-3.48 0-2.12-1.36-3.613-3.266-3.613Zm16.748 5.595.406.591c.391.614.894.906 1.492.908.621-.012 1.064-.562 1.226-.755 0 0-.307-.27-.686-.72-.517-.614-1.214-1.755-1.24-1.803l-1.198 1.779Zm-3.205-1.955c0-2.08-1.52-3.64-3.52-3.64s-3.467 1.587-3.467 3.573a3.48 3.48 0 0 0 3.507 3.52c1.413 0 2.626-.84 3.253-2.293h-2.04l-.093.093c-.427.4-.72.533-1.227.533-.787 0-1.373-.506-1.453-1.266h4.986c.04-.214.054-.307.054-.52Zm-7.671-.219c0 .769.11 1.701.868 2.722l.056.069c-.306.526-.742.88-1.248.88-.399 0-.814-.211-1.138-.579a2.177 2.177 0 0 1-.538-1.441V6.409H9.86l-.001 5.421Zm9.283 3.46h-2.39l2.247-3.332-2.247-3.335h2.39l2.248 3.335-2.248 3.332Zm1.593-1.286Zm-17.162-.342c-.933 0-1.68-.773-1.68-1.72s.76-1.666 1.68-1.666c.92 0 1.68.733 1.68 1.68 0 .946-.733 1.706-1.68 1.706Zm18.361-1.974L24 8.622h-2.391l-.87 1.293 1.195 1.773Zm-9.404-.466c.16-.706.72-1.133 1.493-1.133.773 0 1.373.467 1.507 1.133h-3Z" />
                  </svg>
                  {plexLoading ? "Waiting for Plex authentication..." : "Sign in with Plex"}
                </Button>
                {plexLoading && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="w-full cursor-pointer"
                    onClick={cancelPlexAuth}
                  >
                    Cancel
                  </Button>
                )}
              </div>
              {authUrl && plexLoading && (
                <p className="text-center text-sm text-muted-foreground">
                  A new window should have opened. If not,{" "}
                  <a
                    href={authUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline hover:text-foreground"
                  >
                    click here
                  </a>{" "}
                  and return to this tab when done.
                </p>
              )}
              {plexError && (
                <InlineError>{plexError}</InlineError>
              )}
            </>
          )}
          {/* SSO login button */}
          {ssoEnabled && (
            <>
              {(plexLoginEnabled || setupRequired) && (
                <div className="relative">
                  <div className="absolute inset-0 flex items-center">
                    <span className="w-full border-t" />
                  </div>
                  <div className="relative flex justify-center text-xs uppercase">
                    <span className="bg-card px-2 text-muted-foreground">or</span>
                  </div>
                </div>
              )}
              <Button
                asChild
                variant="outline"
                size="lg"
                className="w-full cursor-pointer border-primary/30 bg-primary/5 hover:bg-primary/10 hover:border-primary/50"
              >
                <a
                  href={
                    ssoMode === "FORWARD_AUTH"
                      ? "/api/auth/sso/forward"
                      : "/api/auth/sso/oidc/login"
                  }
                >
                  <LogIn className="mr-2 h-5 w-5" />
                  Sign in with SSO
                </a>
              </Button>
            </>
          )}
          {/* An SSO refusal is shown whether or not the button is: a sign-in
              refused because SSO can no longer be offered lands here with the
              button gone, and the message is what says why. */}
          {ssoError && (
            <InlineError>{ssoError}</InlineError>
          )}
          {credentialsNotRestored > 0 && (
            <p role="status" className="rounded-md border border-amber/25 bg-amber-dim p-3 text-sm text-amber">
              The backup was restored, except for {credentialsNotRestored} stored credential
              {credentialsNotRestored === 1 ? "" : "s"} that another install&apos;s encryption key encrypted. Sign in and
              enter them again in Settings.
            </p>
          )}
          {ssoUnavailable && !setupRequired && (
            <InlineError multiline>SSO login is turned on but cannot be offered: {ssoUnavailable}</InlineError>
          )}
          {/* Setup prompt when no account exists */}
          {setupRequired && (
            <>
              <div className="relative">
                <div className="absolute inset-0 flex items-center">
                  <span className="w-full border-t" />
                </div>
                <div className="relative flex justify-center text-xs uppercase">
                  <span className="bg-card px-2 text-muted-foreground">or</span>
                </div>
              </div>
              {!showSetupForm ? (
                <Button
                  onClick={() => setShowSetupForm(true)}
                  className="w-full cursor-pointer"
                  size="lg"
                >
                  Create Local Account
                </Button>
              ) : (
                <form onSubmit={handleSetup} className="space-y-3">
                  <div className="space-y-2">
                    <Label htmlFor="setup-username">Username</Label>
                    <Input
                      id="setup-username"
                      type="text"
                      autoComplete="username"
                      value={setupUsername}
                      onChange={(e) => setSetupUsername(e.target.value)}
                      placeholder="admin"
                      disabled={setupLoading}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="setup-password">Password</Label>
                    <Input
                      id="setup-password"
                      type="password"
                      autoComplete="new-password"
                      value={setupPassword}
                      onChange={(e) => setSetupPassword(e.target.value)}
                      placeholder="At least 8 characters"
                      disabled={setupLoading}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="setup-confirm-password">Confirm Password</Label>
                    <Input
                      id="setup-confirm-password"
                      type="password"
                      autoComplete="new-password"
                      value={setupConfirmPassword}
                      onChange={(e) => setSetupConfirmPassword(e.target.value)}
                      placeholder="Repeat password"
                      disabled={setupLoading}
                    />
                  </div>
                  {setupError && (
                    <InlineError>{setupError}</InlineError>
                  )}
                  <LoadingButton
                    type="submit"
                    className="w-full cursor-pointer"
                    size="lg"
                    loading={setupLoading}
                  >
                    {setupLoading ? "Creating account..." : "Create Account"}
                  </LoadingButton>
                </form>
              )}
              {/* Restore from backup option */}
              <div className="relative">
                <div className="absolute inset-0 flex items-center">
                  <span className="w-full border-t" />
                </div>
                <div className="relative flex justify-center text-xs uppercase">
                  <span className="bg-card px-2 text-muted-foreground">or</span>
                </div>
              </div>
              {!showRestoreFlow ? (
                <Button
                  variant="outline"
                  onClick={handleShowRestore}
                  className="w-full cursor-pointer"
                  size="lg"
                >
                  <RotateCcw className="mr-2 h-4 w-4" />
                  Restore from Backup
                </Button>
              ) : (
                <div className="space-y-3">
                  {loadingBackups ? (
                    <div className="flex items-center justify-center py-4">
                      <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                      <span className="ml-2 text-sm text-muted-foreground">Loading backups...</span>
                    </div>
                  ) : backupFiles.length === 0 ? (
                    <div className="flex items-center gap-2 rounded-md bg-muted p-3 text-sm text-muted-foreground">
                      <AlertCircle className="h-4 w-4 shrink-0" />
                      No backup files found. Place backup files in the /config/backups directory.
                    </div>
                  ) : (
                    <>
                      <div className="space-y-2">
                        <Label htmlFor="backup-select">Select Backup</Label>
                        <Select value={selectedBackup} onValueChange={(v) => { setSelectedBackup(v); setRestorePassphrase(""); setRestoreError(null); }}>
                          <SelectTrigger id="backup-select" className="w-full">
                            <SelectValue placeholder="Choose a backup..." />
                          </SelectTrigger>
                          <SelectContent>
                            {backupFiles.map((b) => (
                              <SelectItem key={b.filename} value={b.filename}>
                                {new Date(b.createdAt).toLocaleString()} ({b.size < 1024 * 1024 ? `${(b.size / 1024).toFixed(1)} KB` : `${(b.size / 1024 / 1024).toFixed(1)} MB`}){b.tables && Object.keys(b.tables).length > 0 ? ` ${Object.values(b.tables).reduce((a, c) => a + c, 0).toLocaleString()} rows` : ""}{b.encrypted ? " (encrypted)" : ""}{b.configOnly !== undefined ? (b.configOnly !== false ? " (config)" : " (full)") : ""}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      {selectedBackupCredentialsLost && (
                        <p className="text-xs text-amber">
                          The credentials in this backup were encrypted with a different encryption key. Everything
                          else will be restored; tokens, API keys and the SSO client secret will be empty and must be
                          entered again in Settings. To restore them too — needed if SSO is your only way to sign
                          in — start Librariarr with the original ENCRYPTION_KEY (or /config/.encryption-key) first.
                        </p>
                      )}
                      {selectedBackupEncrypted && (
                        <div className="space-y-2">
                          <Label htmlFor="restore-passphrase">Encryption Passphrase</Label>
                          <Input
                            id="restore-passphrase"
                            type="password"
                            value={restorePassphrase}
                            onChange={(e) => setRestorePassphrase(e.target.value)}
                            placeholder="Enter backup passphrase"
                            disabled={restoreLoading}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                handleRestore();
                              }
                            }}
                          />
                        </div>
                      )}
                      <LoadingButton
                        onClick={handleRestore}
                        className="w-full cursor-pointer"
                        size="lg"
                        loading={restoreLoading}
                        disabled={!selectedBackup || (selectedBackupEncrypted && !restorePassphrase)}
                      >
                        {restoreLoading ? "Restoring..." : "Restore Selected Backup"}
                      </LoadingButton>
                      {restoreLoading && restoreProgress && (
                        <p className="text-xs text-muted-foreground text-center">{restoreProgress}</p>
                      )}
                    </>
                  )}
                  {restoreError && (
                    <InlineError>{restoreError}</InlineError>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="w-full cursor-pointer"
                    onClick={() => {
                      setShowRestoreFlow(false);
                      setRestoreError(null);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              )}
            </>
          )}
          {/* Local auth form */}
          {localAuthEnabled && (
            <>
              {(plexLoginEnabled || setupRequired || ssoEnabled) && (
                <div className="relative">
                  <div className="absolute inset-0 flex items-center">
                    <span className="w-full border-t" />
                  </div>
                  <div className="relative flex justify-center text-xs uppercase">
                    <span className="bg-card px-2 text-muted-foreground">or</span>
                  </div>
                </div>
              )}
              <form onSubmit={handleLocalLogin} className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="username">Username</Label>
                  <Input
                    id="username"
                    type="text"
                    autoComplete="username"
                    value={localUsername}
                    onChange={(e) => setLocalUsername(e.target.value)}
                    disabled={localLoading}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="password">Password</Label>
                  <Input
                    id="password"
                    type="password"
                    autoComplete="current-password"
                    value={localPassword}
                    onChange={(e) => setLocalPassword(e.target.value)}
                    disabled={localLoading}
                  />
                </div>
                {localError && (
                  <InlineError>{localError}</InlineError>
                )}
                <LoadingButton
                  type="submit"
                  className="w-full cursor-pointer"
                  size="lg"
                  loading={localLoading}
                >
                  {localLoading ? "Signing in..." : "Sign In"}
                </LoadingButton>
              </form>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
