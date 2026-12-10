"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { LoadingButton } from "@/components/loading-button";
import { SettingsSection } from "../components";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { AddedAtDriftDialog } from "@/components/added-at-drift-dialog";
import {
  CheckCircle,
  DatabaseBackup,
  Download,
  Eye,
  History,
  Loader2,
  Lock,
  Paintbrush,
  Palette,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { ACCENT_PRESETS } from "@/lib/theme/accent-colors";
import {
  COLOR_PALETTE,
  CHIP_CATEGORY_LABELS,
  CHIP_CATEGORY_ORDER,
  getChipBadgeStyle,
} from "@/lib/theme/chip-colors";
import type { ChipColorMap, ChipColorCategory, MediaServer, BackupEntry, RealtimeServerStatus } from "../types";
import { getDuplicateServerNames } from "@/lib/server-styles";
import { ServerTypeChip } from "@/components/server-type-chip";

interface GeneralTabProps {
  // Accent color
  accentColor: string;
  onSaveAccentColor: (name: string) => void;

  // Chip colors
  chipColors: ChipColorMap;
  onSaveChipColor: (category: ChipColorCategory, key: string, hex: string) => void;
  onResetChipColors: () => void;

  // Dedup stats
  dedupStats: boolean;
  savingDedup: boolean;
  onSaveDedupSetting: (checked: boolean) => void;

  // Real-time server sync
  realtimeSync: boolean;
  savingRealtime: boolean;
  onSaveRealtimeSetting: (checked: boolean) => void;
  realtimeServers: RealtimeServerStatus[];

  // Original date added
  preserveOriginalAddedAt: boolean;
  restorePlexAddedAt: boolean;
  savingAddedAt: boolean;
  onSaveAddedAtSetting: (value: { preserveOriginalAddedAt: boolean; restorePlexAddedAt: boolean }) => void;

  // Log retention
  logRetentionDays: number;
  logRetentionInput: string;
  savingLogRetention: boolean;
  onLogRetentionInputChange: (value: string) => void;
  onSaveLogRetention: () => void;

  // Action history retention
  actionRetentionDays: number;
  actionRetentionInput: string;
  savingActionRetention: boolean;
  onActionRetentionInputChange: (value: string) => void;
  onSaveActionRetention: () => void;

  // Deletion ceiling — blank means unlimited, which is the default.
  deleteCeilingInput: string;
  savedDeleteCeiling: string;
  savingDeleteCeiling: boolean;
  onDeleteCeilingInputChange: (value: string) => void;
  onSaveDeleteCeiling: () => void;

  // Backup & Restore
  backupSchedule: string;
  backupRetentionCount: number;
  backups: BackupEntry[];
  backupLoading: boolean;
  backupSaving: boolean;
  creatingBackup: boolean;
  restoringBackup: string | null;
  /** Backups being downloaded right now (each button shows its own). */
  downloadingBackups: readonly string[];
  restoreProgress: string | null;
  hasBackupPassword: boolean;
  /** Without a password, a backup keeps its credentials encrypted under this install's key. */
  backupCredentialsKeyEncrypted: boolean;
  savingBackupPassword: boolean;
  onBackupScheduleChange: (value: string) => void;
  onBackupRetentionCountChange: (value: number) => void;
  onSaveBackupRetention: () => void;
  onSaveBackupPassword: (password: string | null) => void;
  onCreateBackup: (includeMediaData?: boolean) => void;
  onDownloadBackup: (filename: string) => void;
  onRestoreBackup: (filename: string, passphrase?: string) => void;
  onDeleteBackup: (filename: string) => void;

  // Library Display (multi-server)
  servers: MediaServer[];
  preferredTitleServerId: string | null;
  preferredArtworkServerId: string | null;
  onSavePreferredTitleServer: (value: string) => void;
  onSavePreferredArtworkServer: (value: string) => void;
}

export function GeneralTab({
  accentColor,
  onSaveAccentColor,
  chipColors,
  onSaveChipColor,
  onResetChipColors,
  dedupStats,
  savingDedup,
  onSaveDedupSetting,
  realtimeSync,
  savingRealtime,
  onSaveRealtimeSetting,
  realtimeServers,
  preserveOriginalAddedAt,
  restorePlexAddedAt,
  savingAddedAt,
  onSaveAddedAtSetting,
  logRetentionDays,
  logRetentionInput,
  savingLogRetention,
  onLogRetentionInputChange,
  onSaveLogRetention,
  actionRetentionDays,
  actionRetentionInput,
  savingActionRetention,
  onActionRetentionInputChange,
  onSaveActionRetention,
  deleteCeilingInput,
  savedDeleteCeiling,
  savingDeleteCeiling,
  onDeleteCeilingInputChange,
  onSaveDeleteCeiling,
  backupSchedule,
  backupRetentionCount,
  backups,
  backupLoading,
  backupSaving,
  creatingBackup,
  restoringBackup,
  downloadingBackups,
  restoreProgress,
  hasBackupPassword,
  backupCredentialsKeyEncrypted,
  savingBackupPassword,
  onBackupScheduleChange,
  onBackupRetentionCountChange,
  onSaveBackupRetention,
  onSaveBackupPassword,
  onCreateBackup,
  onDownloadBackup,
  onRestoreBackup,
  onDeleteBackup,
  servers,
  preferredTitleServerId,
  preferredArtworkServerId,
  onSavePreferredTitleServer,
  onSavePreferredArtworkServer,
}: GeneralTabProps) {
  const [encryptionPasswordInput, setEncryptionPasswordInput] = useState("");
  const [showPasswordForm, setShowPasswordForm] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState<BackupEntry | null>(null);
  const [restorePassphraseInput, setRestorePassphraseInput] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [includeMediaData, setIncludeMediaData] = useState(false);

  const dupeNames = useMemo(() => getDuplicateServerNames(servers), [servers]);

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h2 className="text-xl font-bold font-display">General</h2>
        <p className="text-sm text-muted-foreground">
          Theme, display options, retention, and backup settings.
        </p>
      </div>

      {/* Appearance */}
      <section className="space-y-4">
        <h3 className="eyebrow">Appearance</h3>

        <SettingsSection icon={Palette} title="Accent Color" description="Choose a color theme for buttons, active items, and highlights.">
            <div className="flex flex-wrap gap-3">
              {ACCENT_PRESETS.map((preset) => (
                <button
                  key={preset.name}
                  type="button"
                  onClick={() => onSaveAccentColor(preset.name)}
                  className={`relative h-8 w-8 rounded-full border-2 transition-all ${
                    accentColor === preset.name
                      ? "border-foreground scale-110"
                      : "border-transparent hover:scale-105"
                  }`}
                  style={{ backgroundColor: preset.color }}
                  title={preset.label}
                >
                  {accentColor === preset.name && (
                    <CheckCircle className="absolute inset-0 m-auto h-4 w-4 text-white drop-shadow-[0_1px_2px_oklch(0_0_0/0.5)]" />
                  )}
                </button>
              ))}
            </div>
        </SettingsSection>

        <SettingsSection
          icon={Paintbrush}
          title="Badge & Chart Colors"
          description="Customize colors for resolution, dynamic range, and audio profile badges and charts."
          action={
            <Button variant="ghost" size="sm" className="text-xs" onClick={onResetChipColors}>
              Reset to Defaults
            </Button>
          }
        >
            <div className="space-y-5">
              {CHIP_CATEGORY_ORDER.map((category) => (
                <div key={category}>
                  <p className="text-sm font-medium mb-2">{CHIP_CATEGORY_LABELS[category]}</p>
                  <div className="flex flex-wrap gap-2">
                    {Object.entries(chipColors[category]).map(([value, hex]) => (
                      <Popover key={value}>
                        <PopoverTrigger asChild>
                          <button
                            className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs transition-colors hover:bg-muted cursor-pointer"
                            style={getChipBadgeStyle(hex)}
                          >
                            <span
                              className="h-3 w-3 rounded-full shrink-0 border border-white/20"
                              style={{ backgroundColor: hex }}
                            />
                            {value}
                          </button>
                        </PopoverTrigger>
                        <PopoverContent align="start" className="w-auto p-3" sideOffset={4}>
                          <p className="text-xs font-medium mb-2">{value}</p>
                          <div className="grid grid-cols-6 gap-1.5">
                            {COLOR_PALETTE.map((preset) => (
                              <button
                                key={preset.hex}
                                className={cn(
                                  "h-7 w-7 rounded-full border-2 transition-all hover:scale-110",
                                  hex === preset.hex
                                    ? "border-foreground scale-110"
                                    : "border-transparent"
                                )}
                                style={{ backgroundColor: preset.hex }}
                                title={preset.name}
                                onClick={() => onSaveChipColor(category, value, preset.hex)}
                              />
                            ))}
                          </div>
                        </PopoverContent>
                      </Popover>
                    ))}
                  </div>
                </div>
              ))}
            </div>
        </SettingsSection>
      </section>

      {/* Display */}
      <SettingsSection icon={Eye} title="Display" description="Configure how stats and library data are presented across the app." contentClassName="space-y-6">
          <div className="flex items-center justify-between">
            <div className="space-y-0.5">
              <Label>Deduplicate stats across servers</Label>
              <p className="text-sm text-muted-foreground">
                When enabled, items that exist on multiple media servers are counted once in dashboard statistics.
              </p>
            </div>
            <Switch
              checked={dedupStats}
              onCheckedChange={(checked) => onSaveDedupSetting(checked)}
              disabled={savingDedup}
            />
          </div>

          <Separator />

          <div className="flex items-center justify-between">
            <div className="space-y-0.5">
              <Label>Real-time server sync</Label>
              <p className="text-sm text-muted-foreground">
                Keep a live WebSocket to each server for instant active-session updates and stream enforcement,
                plus near-real-time library and watch-history sync between scheduled runs. Turn off to rely on
                scheduled polling only (useful if a reverse proxy blocks WebSockets).
              </p>
            </div>
            <Switch
              checked={realtimeSync}
              onCheckedChange={(checked) => onSaveRealtimeSetting(checked)}
              disabled={savingRealtime}
            />
          </div>
          {realtimeSync && realtimeServers.length > 0 && (
            <RealtimeConnectionList servers={realtimeServers} />
          )}

          <Separator />

          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="preserve-original-added-at">Preserve original date added</Label>
              <p className="text-sm text-muted-foreground">
                Keep the earliest date added Librariarr has seen for each item when its file is replaced
                (a quality upgrade or downgrade), instead of the newer date the media server assigns. Applies
                to Date Added rules, sorting and Recently Added in Librariarr from the next sync.
              </p>
            </div>
            <Switch
              id="preserve-original-added-at"
              checked={preserveOriginalAddedAt}
              onCheckedChange={(checked) =>
                onSaveAddedAtSetting({ preserveOriginalAddedAt: checked, restorePlexAddedAt })
              }
              disabled={savingAddedAt}
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="restore-plex-added-at">Restore the date in Plex</Label>
              <p className="text-sm text-muted-foreground">
                Also write the preserved date back to Plex and lock it, so replaced files stop appearing in
                Plex&apos;s Recently Added. Jellyfin and Emby are not changed. Turning this off does not unlock the
                dates already written: Plex keeps them until you unlock the field on the item.
              </p>
            </div>
            <Switch
              id="restore-plex-added-at"
              checked={preserveOriginalAddedAt && restorePlexAddedAt}
              onCheckedChange={(checked) =>
                onSaveAddedAtSetting({ preserveOriginalAddedAt, restorePlexAddedAt: checked })
              }
              disabled={savingAddedAt || !preserveOriginalAddedAt}
            />
          </div>

          {preserveOriginalAddedAt && servers.some((s) => s.type === "PLEX" && s.enabled) && (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className="space-y-0.5">
                <Label>Out-of-sync dates in Plex</Label>
                <p className="text-sm text-muted-foreground">
                  Compare every Plex item&apos;s date added with its preserved original date, preview the items
                  that differ, and set them back in Plex.
                </p>
              </div>
              <AddedAtDriftDialog className="shrink-0" />
            </div>
          )}

          {servers.length > 1 && (
            <>
              <Separator />
              <div className="space-y-4">
                <h4 className="text-sm font-medium">Library Display</h4>
                <div>
                  <Label htmlFor="title-preference">Preferred Title Source</Label>
                  <p className="text-sm text-muted-foreground mb-2">
                    When the same media exists on multiple servers, use titles from this server.
                  </p>
                  <Select
                    value={preferredTitleServerId ?? "none"}
                    onValueChange={onSavePreferredTitleServer}
                  >
                    <SelectTrigger id="title-preference" className="w-full sm:w-60">
                      <SelectValue placeholder="No preference" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">No preference</SelectItem>
                      {servers.map((s) => (
                        <SelectItem key={s.id} value={s.id}>
                          <span className="inline-flex items-center gap-1.5">
                            {s.name}
                            {dupeNames.has(s.name) && <ServerTypeChip type={s.type} />}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label htmlFor="artwork-preference">Preferred Artwork Source</Label>
                  <p className="text-sm text-muted-foreground mb-2">
                    When the same media exists on multiple servers, use artwork from this server.
                  </p>
                  <Select
                    value={preferredArtworkServerId ?? "none"}
                    onValueChange={onSavePreferredArtworkServer}
                  >
                    <SelectTrigger id="artwork-preference" className="w-full sm:w-60">
                      <SelectValue placeholder="No preference" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">No preference</SelectItem>
                      {servers.map((s) => (
                        <SelectItem key={s.id} value={s.id}>
                          <span className="inline-flex items-center gap-1.5">
                            {s.name}
                            {dupeNames.has(s.name) && <ServerTypeChip type={s.type} />}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </>
          )}
      </SettingsSection>

      {/* Data Retention */}
      <SettingsSection icon={History} title="Data Retention" description="How long logs and action history are kept before being archived or pruned.">
          <div className="grid gap-6 sm:grid-cols-2">
            <div>
              <Label htmlFor="log-retention">Keep logs for</Label>
              <div className="mt-1.5 flex items-center gap-2">
                <Input
                  id="log-retention"
                  type="number"
                  min={1}
                  max={365}
                  value={logRetentionInput}
                  onChange={(e) => onLogRetentionInputChange(e.target.value)}
                  className="w-20"
                />
                <span className="text-sm text-muted-foreground">days</span>
                <LoadingButton
                  size="sm"
                  onClick={onSaveLogRetention}
                  disabled={logRetentionInput === String(logRetentionDays)}
                  loading={savingLogRetention}
                >
                  Save
                </LoadingButton>
              </div>
              <p className="mt-1.5 text-xs text-muted-foreground">
                Previous days&apos; logs are archived to compressed tarballs in the config folder. Archives older than this are pruned.
              </p>
            </div>
            <div>
              <Label htmlFor="action-retention">Keep action history for</Label>
              <div className="mt-1.5 flex items-center gap-2">
                <Input
                  id="action-retention"
                  type="number"
                  min={0}
                  max={365}
                  value={actionRetentionInput}
                  onChange={(e) => onActionRetentionInputChange(e.target.value)}
                  className="w-20"
                />
                <span className="text-sm text-muted-foreground">days</span>
                <LoadingButton
                  size="sm"
                  onClick={onSaveActionRetention}
                  disabled={actionRetentionInput === String(actionRetentionDays)}
                  loading={savingActionRetention}
                >
                  Save
                </LoadingButton>
              </div>
              <p className="mt-1.5 text-xs text-muted-foreground">
                Completed and failed actions that ran more than this long ago are automatically deleted. Set to 0 to keep forever.
              </p>
            </div>
            <div>
              <Label htmlFor="delete-ceiling">Delete without asking, up to</Label>
              <div className="mt-1.5 flex items-center gap-2">
                <Input
                  id="delete-ceiling"
                  type="number"
                  min={1}
                  placeholder="No limit"
                  value={deleteCeilingInput}
                  onChange={(e) => onDeleteCeilingInputChange(e.target.value)}
                  className="w-28"
                />
                <span className="text-sm text-muted-foreground">items per run</span>
                <LoadingButton
                  size="sm"
                  onClick={onSaveDeleteCeiling}
                  disabled={deleteCeilingInput === savedDeleteCeiling}
                  loading={savingDeleteCeiling}
                >
                  Save
                </LoadingButton>
              </div>
              <p className="mt-1.5 text-xs text-muted-foreground">
                A run that would delete more than this is held instead: nothing is deleted, the
                actions stay on the Pending page, and you execute them there once you have looked.
                Counts only deletions, across all rule sets. Leave empty for no limit.
              </p>
            </div>
          </div>
      </SettingsSection>

      {/* Backup & Restore */}
      <SettingsSection icon={DatabaseBackup} title="Backup & Restore" description="Schedule automatic backups, manage encryption, and restore from previous backups." contentClassName="space-y-6">
          {/* Schedule */}
          <div>
            <h4 className="text-sm font-medium mb-3">Schedule</h4>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label htmlFor="backup-schedule">Backup Schedule</Label>
                <Select
                  value={backupSchedule}
                  onValueChange={onBackupScheduleChange}
                >
                  <SelectTrigger id="backup-schedule" className="mt-1.5">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="MANUAL">Manual only</SelectItem>
                    <SelectItem value="EVERY_6H">Every 6 hours</SelectItem>
                    <SelectItem value="EVERY_12H">Every 12 hours</SelectItem>
                    <SelectItem value="DAILY">Daily</SelectItem>
                    <SelectItem value="WEEKLY">Weekly</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label htmlFor="backup-retention">Keep backups</Label>
                <div className="mt-1.5 flex items-center gap-2">
                  <Input
                    id="backup-retention"
                    type="number"
                    min={1}
                    max={100}
                    value={backupRetentionCount}
                    onChange={(e) => onBackupRetentionCountChange(Number(e.target.value) || 7)}
                    className="w-20"
                  />
                  <span className="text-sm text-muted-foreground">most recent</span>
                  <Button
                    size="sm"
                    disabled={backupSaving}
                    onClick={onSaveBackupRetention}
                  >
                    Save
                  </Button>
                </div>
              </div>
            </div>
          </div>

          <Separator />

          {/* Encryption */}
          <div>
            <h4 className="text-sm font-medium mb-3">Encryption</h4>
            {hasBackupPassword && !showPasswordForm ? (
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-1.5 text-sm text-green">
                  <Lock className="h-3.5 w-3.5" />
                  Password is set — all backups are encrypted
                </div>
                <Button variant="outline" size="sm" onClick={() => setShowPasswordForm(true)}>Change</Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={savingBackupPassword}
                  onClick={() => onSaveBackupPassword(null)}
                >
                  Remove
                </Button>
              </div>
            ) : !hasBackupPassword && !showPasswordForm ? (
              <div className="space-y-2">
                <p className="text-sm text-muted-foreground">
                  {backupCredentialsKeyEncrypted
                    ? "No encryption password set — backups are readable files; only the credentials in them are encrypted, with this install's key."
                    : "No encryption password set — backups are unencrypted."}
                </p>
                <Button variant="outline" size="sm" onClick={() => setShowPasswordForm(true)}>Set Password</Button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <Input
                  type="password"
                  placeholder="Min 8 characters"
                  value={encryptionPasswordInput}
                  onChange={(e) => setEncryptionPasswordInput(e.target.value)}
                  className="max-w-xs h-9 text-sm"
                />
                <LoadingButton
                  size="sm"
                  disabled={encryptionPasswordInput.length < 8}
                  onClick={() => {
                    onSaveBackupPassword(encryptionPasswordInput);
                    setEncryptionPasswordInput("");
                    setShowPasswordForm(false);
                  }}
                  loading={savingBackupPassword}
                >
                  Save
                </LoadingButton>
                <Button variant="ghost" size="sm" onClick={() => { setShowPasswordForm(false); setEncryptionPasswordInput(""); }}>
                  Cancel
                </Button>
              </div>
            )}
          </div>

          <Separator />

          {/* Create Backup */}
          <div>
            <h4 className="text-sm font-medium mb-3">Create Backup</h4>
            <div className="flex items-center gap-3">
              <LoadingButton
                size="sm"
                onClick={() => onCreateBackup(includeMediaData)}
                loading={creatingBackup}
                icon={DatabaseBackup}
              >
                Create Backup
              </LoadingButton>
              <Label className="flex items-center gap-2 text-sm cursor-pointer font-normal">
                <Checkbox
                  checked={includeMediaData}
                  onCheckedChange={(v) => setIncludeMediaData(v === true)}
                />
                Include media data
              </Label>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              By default, backups only include settings and configuration. Media data, streams, and logs are retrieved during a full sync.
            </p>
            {/* Not while loading: which of the two applies is not known yet. */}
            {!hasBackupPassword && !backupLoading && (
              <p className="mt-2 text-xs text-amber">
                {backupCredentialsKeyEncrypted
                  ? "No encryption password is set. Your Plex token, integration API keys and SSO client secret are kept encrypted in this backup with this install's encryption key, so they restore only where that key is present — on another install everything else restores and they must be entered again. The rest of the file is readable, including your account's password hash and your server addresses: set an encryption password above before the file leaves this host, or for a backup that restores anywhere."
                  : "No encryption password is set, so this backup will be written unencrypted. Backups contain your Plex token, integration API keys and SSO client secret in plaintext — set an encryption password above before creating or downloading one."}
              </p>
            )}
          </div>

          {(backups.length > 0 || backupLoading) && <Separator />}

          {/* Available Backups */}
          {backups.length > 0 && (
            <div>
              <h4 className="text-sm font-medium mb-3">Available Backups</h4>
              <div className="space-y-1.5 max-h-64 overflow-y-auto">
                {backups.map((b) => (
                  <div key={b.filename} className="space-y-1.5 rounded-md border p-2.5 text-sm">
                    <div className="flex items-center justify-between">
                      <div className="min-w-0">
                        <p className="font-medium [overflow-wrap:anywhere]">
                          {b.filename}
                          {b.encrypted && <Lock className="ml-1.5 inline h-3 w-3 align-[-1px] text-muted-foreground" />}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {new Date(b.createdAt).toLocaleString()} — {b.size < 1024 * 1024 ? `${(b.size / 1024).toFixed(1)} KB` : `${(b.size / 1024 / 1024).toFixed(1)} MB`}
                          {b.tables && Object.keys(b.tables).length > 0
                            ? ` — ${Object.values(b.tables).reduce((a, c) => a + c, 0).toLocaleString()} rows`
                            : " — rows unknown"}
                          {b.encrypted && " — encrypted"}
                          {b.credentialsEncrypted &&
                            (b.credentialsRestorable === false
                              ? " — credentials need the original encryption key"
                              : " — credentials encrypted")}
                          {b.configOnly !== undefined ? (b.configOnly !== false ? " — config only" : " — full") : ""}
                        </p>
                      </div>
                      <div className="flex gap-1 shrink-0 ml-2">
                        <LoadingButton
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8"
                          aria-label={`Download backup ${b.filename}`}
                          onClick={() => onDownloadBackup(b.filename)}
                          loading={downloadingBackups.includes(b.filename)}
                          icon={Download}
                          iconClassName="h-3.5 w-3.5"
                        >
                        </LoadingButton>
                        <LoadingButton
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8"
                          aria-label={`Restore backup ${b.filename}`}
                          onClick={() => {
                            setConfirmRestore(b);
                            setRestorePassphraseInput("");
                          }}
                          loading={restoringBackup === b.filename}
                          icon={RotateCcw}
                          iconClassName="h-3.5 w-3.5"
                        >
                        </LoadingButton>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-destructive hover:text-destructive"
                          aria-label={`Delete backup ${b.filename}`}
                          onClick={() => setConfirmDelete(b.filename)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                    {restoringBackup === b.filename && restoreProgress && (
                      <div className="flex items-center gap-2 pt-1 text-xs text-muted-foreground">
                        <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                        {restoreProgress}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
          {backupLoading && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading backups...
            </div>
          )}
      </SettingsSection>

      {/* Restore confirmation — destructive: wipes all data and logs out. */}
      <ConfirmDialog
        open={!!confirmRestore}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmRestore(null);
            setRestorePassphraseInput("");
          }
        }}
        title="Restore backup?"
        description={
          <>
            Restoring &quot;{confirmRestore?.filename}&quot; will replace all current data and log you out. This
            cannot be undone.
          </>
        }
        confirmLabel="Restore"
        confirmIcon={RotateCcw}
        destructive
        confirmDisabled={!!confirmRestore?.encrypted && !restorePassphraseInput}
        onConfirm={() => {
          if (!confirmRestore) return;
          onRestoreBackup(confirmRestore.filename, confirmRestore.encrypted ? restorePassphraseInput : undefined);
        }}
      >
          {confirmRestore?.credentialsEncrypted && confirmRestore.credentialsRestorable === false && (
            <p className="text-xs text-amber">
              The credentials in this backup were encrypted with a different encryption key. Everything else will be
              restored; tokens, API keys and the SSO client secret will be empty and must be entered again in
              Settings. If SSO is your only way to sign in, restore with the original key instead.
            </p>
          )}
          {confirmRestore?.encrypted && (
            <div className="space-y-1.5">
              <Label htmlFor="restore-passphrase">Passphrase</Label>
              <Input
                id="restore-passphrase"
                type="password"
                placeholder="Enter the backup passphrase"
                value={restorePassphraseInput}
                onChange={(e) => setRestorePassphraseInput(e.target.value)}
                autoFocus
              />
              <p className="text-xs text-muted-foreground">
                This backup is encrypted and requires its passphrase to restore.
              </p>
            </div>
          )}
      </ConfirmDialog>

      {/* Delete backup confirmation */}
      <ConfirmDialog
        open={!!confirmDelete}
        onOpenChange={(open) => { if (!open) setConfirmDelete(null); }}
        title="Delete backup?"
        description={<>&quot;{confirmDelete}&quot; will be permanently deleted.</>}
        confirmLabel="Delete"
        confirmIcon={Trash2}
        destructive
        onConfirm={() => {
          if (confirmDelete) onDeleteBackup(confirmDelete);
        }}
      />
    </div>
  );
}

const REALTIME_STATUS_DISPLAY: Record<RealtimeServerStatus["status"], { label: string; dot: string }> = {
  connected: { label: "Connected", dot: "bg-green" },
  connecting: { label: "Connecting…", dot: "bg-amber" },
  disconnected: { label: "Not connected", dot: "bg-red" },
};

/**
 * One line per enabled server under the real-time toggle. A proxy that drops
 * the WebSocket upgrade stops real-time updates while every sync still works,
 * so this is the only place that failure shows.
 */
function RealtimeConnectionList({ servers }: { servers: RealtimeServerStatus[] }) {
  const dupeNames = useMemo(() => getDuplicateServerNames(servers), [servers]);
  const anyDown = servers.some((s) => s.status === "disconnected");
  return (
    <div className="space-y-2" data-testid="realtime-connection-status">
      <ul className="space-y-1.5" aria-label="Real-time connection per server">
        {servers.map((server) => {
          const display = REALTIME_STATUS_DISPLAY[server.status];
          return (
            <li key={server.serverId} className="flex min-w-0 items-center gap-2 text-sm">
              <span className={cn("h-2 w-2 shrink-0 rounded-full", display.dot)} aria-hidden="true" />
              <span className="min-w-0 truncate">{server.name}</span>
              {dupeNames.has(server.name) && <ServerTypeChip type={server.type} />}
              <span className="ml-auto shrink-0 text-muted-foreground">{display.label}</span>
            </li>
          );
        })}
      </ul>
      {anyDown && (
        <p className="text-xs text-muted-foreground">
          Librariarr keeps retrying, and scheduled syncs still run. If the server is up, check that any
          reverse proxy in front of it forwards WebSocket upgrades (the <code>Upgrade</code> and{" "}
          <code>Connection</code> headers).
        </p>
      )}
    </div>
  );
}
