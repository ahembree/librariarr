"use client";

import { useState } from "react";
import { Plus, LayoutDashboard } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { LucideIcon } from "lucide-react";
import {
  CARD_REGISTRY,
  type DashboardTab,
  type CustomCardConfig,
} from "@/lib/dashboard/card-registry";
import { CustomCardDialog } from "@/components/custom-card-dialog";
import type { CustomCardUserScope } from "@/lib/dashboard/custom-card-data";

/** One built-in card the menu offers. */
export interface AddCardOption {
  id: string;
  label: string;
  description: string;
  icon: LucideIcon;
}

interface AddCardDropdownProps {
  /** The dashboard tab whose cards are offered; ignored with `options`. */
  tab?: DashboardTab;
  /** The built-in cards to offer in place of the dashboard's (the user page's). */
  options?: AddCardOption[];
  existingCards: string[];
  onAdd: (cardId: string) => void;
  onAddCustom: (config: CustomCardConfig) => void;
  /** The dashboard's selection, which the custom card preview is drawn for. */
  serverId?: string;
  filterType?: "MOVIE" | "SERIES" | "MUSIC";
  availableTypes?: string[];
  /** On a media-server user's page: the custom card preview counts only what that account played. */
  userScope?: CustomCardUserScope;
}

export function AddCardDropdown({
  tab = "main",
  options,
  existingCards,
  onAdd,
  onAddCustom,
  serverId,
  filterType,
  availableTypes,
  userScope,
}: AddCardDropdownProps) {
  const [dialogOpen, setDialogOpen] = useState(false);

  const existingSet = new Set(existingCards);
  const available: AddCardOption[] = (options ?? CARD_REGISTRY.filter((card) => card.allowedTabs.includes(tab))).filter(
    (card) => !existingSet.has(card.id),
  );

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="default">
            <Plus className="mr-2 h-4 w-4" />
            Add Card
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="center" className="w-64 max-w-[calc(100vw-2rem)]">
          {/* Custom Card — always at top */}
          <DropdownMenuItem
            onClick={() => setDialogOpen(true)}
            className="cursor-pointer"
          >
            <LayoutDashboard className="mr-2 h-4 w-4 text-muted-foreground" />
            <div className="flex flex-col">
              <span className="text-sm font-medium">Custom Card</span>
              <span className="text-xs text-muted-foreground">
                Create a chart with any dimension and chart type
              </span>
            </div>
          </DropdownMenuItem>
          {available.length > 0 && <DropdownMenuSeparator />}
          {available.map((card) => {
            const Icon = card.icon;
            return (
              <DropdownMenuItem
                key={card.id}
                onClick={() => onAdd(card.id)}
                className="cursor-pointer"
              >
                <Icon className="mr-2 h-4 w-4 text-muted-foreground" />
                <div className="flex flex-col">
                  <span className="text-sm font-medium">{card.label}</span>
                  <span className="text-xs text-muted-foreground">
                    {card.description}
                  </span>
                </div>
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>

      <CustomCardDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        onConfirm={(config) => {
          onAddCustom(config);
          setDialogOpen(false);
        }}
        serverId={serverId}
        filterType={filterType}
        availableTypes={availableTypes}
        userScope={userScope}
      />
    </>
  );
}
