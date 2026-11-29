#!/usr/bin/env bash
set -euo pipefail

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
CYAN='\033[0;36m'
NC='\033[0m'

usage() {
    cat <<EOF
clean_nix.sh — audit and clean the nix store on this machine

Usage: $(basename "$0") [OPTIONS]

Options:
    -n, --dry-run   Audit only: show store size, broken/old GC roots and
                    what GC would remove. Skips rebuild, garbage
                    collection, and optimisation.
    -y, --yes       Answer 'yes' automatically to all prompts (GC root
                    removal, old system generations, integrity check).
    --disk          Also check the disk the store lives on: TRIM all
                    mounted filesystems (fstrim -av) so the SSD learns
                    about space freed by GC, and print a SMART health
                    summary (smartctl; fetched from nixpkgs if missing).
                    With --dry-run, fstrim only reports.
    -h, --help      Show this help message and exit.

Steps performed (without --dry-run):
    1. Store audit (size, broken GC roots, stale 'result' roots,
       old home-manager generations, largest GC roots)
    2. Rebuild system  (nixos-rebuild switch --sudo --flake /home/freerat/config_flake)
    3. Garbage collection (user + root; optional deletion of old
       system generations, asks first unless -y)
    4. Store optimisation (nix-store --optimise, nix store optimise)
    5. Optional store integrity check (nix-store --verify
       --check-contents; slow, asks first unless -y)
    6. Remove broken GC roots, re-run root GC
    7. (--disk) TRIM + SMART disk health check
    8. Final store size + cleanup tips

Examples:
    $(basename "$0") --dry-run    # see what would be cleaned
    $(basename "$0")              # full clean
    $(basename "$0") -y           # full clean, no prompts
    $(basename "$0") -y --disk    # full clean, then TRIM + SMART check
EOF
}

DRY_RUN=false
AUTO_YES=false
DISK_CHECK=false
while [ "$#" -gt 0 ]; do
    case "$1" in
        -h|--help)
            usage
            exit 0
            ;;
        -n|--dry-run)
            DRY_RUN=true
            ;;
        -y|--yes)
            AUTO_YES=true
            ;;
        --disk)
            DISK_CHECK=true
            ;;
        *)
            echo -e "${RED}Unknown option: $1${NC}" >&2
            usage >&2
            exit 1
            ;;
    esac
    shift
done
if [ "$DRY_RUN" = true ]; then
    echo -e "${YELLOW}[DRY RUN] no destructive actions will be taken${NC}"
fi

ask_yes_no() {
    local prompt=$1 answer=""
    if [ "$AUTO_YES" = true ]; then
        printf '%s [y/N] y (auto)\n' "$prompt"
        return 0
    fi
    printf '%s [y/N] ' "$prompt"
    read -r answer < /dev/tty 2>/dev/null || answer=""
    printf '%s\n' "$answer"
    [[ "$answer" =~ ^[yY]([eE][sS])?$ ]]
}

# Authenticate first (sudo -v), then announce that the action has started,
# then run it — so a "started" message always appears once sudo is through.
sudo_run() {
    local desc=$1
    shift
    sudo -v
    if { : > /dev/tty; } 2>/dev/null; then
        echo -e "${CYAN}  [sudo] started: $desc${NC}" > /dev/tty
    else
        echo -e "${CYAN}  [sudo] started: $desc${NC}" >&2
    fi
    sudo "$@"
}

prompt_remove() {
    local -n links=$1
    local label=$2
    [ "${#links[@]}" -eq 0 ] && return 0
    if [ "$DRY_RUN" = true ]; then
        echo -e "${YELLOW}[DRY RUN] would prompt to remove ${#links[@]} $label${NC}"
        return 0
    fi
    if ask_yes_no "Remove ${#links[@]} $label?"; then
        for link in "${links[@]}"; do
            if sudo_run "rm $link" rm "$link"; then
                echo -e "  ${GREEN}[REMOVED]${NC} $link"
            else
                echo -e "  ${RED}[FAILED]${NC} $link" >&2
            fi
        done
    else
        echo "  skipped"
    fi
}

# ─────────────────────────────────────────────
# 1. Store health audit
# ─────────────────────────────────────────────
echo -e "${CYAN}═══ Store audit ═══${NC}"
STORE_SIZE=$(du -sh /nix/store 2>/dev/null | cut -f1 || true)
echo -e "Store size: ${YELLOW}$STORE_SIZE${NC}"
echo ""

# ── 1a. Broken gc roots ──
echo -e "${CYAN}--- Broken GC roots ---${NC}"
BROKEN_COUNT=0
for link in /nix/var/nix/gcroots/auto/*; do
    [ -e "$link" ] || continue
    target=$(readlink "$link" 2>/dev/null || true)
    if [ ! -e "$target" ]; then
        echo -e "  ${RED}[BROKEN]${NC} $link -> $target"
        BROKEN_COUNT=$((BROKEN_COUNT + 1))
    fi
done
if [ "$BROKEN_COUNT" -eq 0 ]; then
    echo "  (none)"
fi
echo ""

# ── 1b. Old project result roots (> 60 days) ──
echo -e "${CYAN}--- Old project results (> 60 days) ---${NC}"
OLD_RESULT_COUNT=0
OLD_RESULT_LINKS=()
CUTOFF_EPOCH=$(date -d "60 days ago" +%s)
for link in /nix/var/nix/gcroots/auto/*; do
    [ -e "$link" ] || continue
    target=$(readlink "$link" 2>/dev/null || true)
    target_base=$(basename "$target" 2>/dev/null || true)
    # skip system profiles, home-manager profiles, flake registries
    case "$target" in
        /nix/var/nix/profiles/*|*flake-registry.json|*home-manager/gcroots/*) continue ;;
    esac
    if echo "$target_base" | grep -qE "^(result|result-)" 2>/dev/null; then
        mtime_epoch=$(stat -c '%Y' "$link" 2>/dev/null || echo 0)
        if [ "$mtime_epoch" -lt "$CUTOFF_EPOCH" ]; then
            age_days=$(( ($(date +%s) - mtime_epoch) / 86400 ))
            size=$(nix path-info -S "$target" 2>/dev/null | awk '{print $2}' || echo "?")
            echo -e "  ${YELLOW}[${age_days}d old]${NC} $(basename "$link") -> $target (${size})"
            OLD_RESULT_COUNT=$((OLD_RESULT_COUNT + 1))
            OLD_RESULT_LINKS+=("$link")
        fi
    fi
done
if [ "$OLD_RESULT_COUNT" -eq 0 ]; then
    echo "  (none)"
fi
prompt_remove OLD_RESULT_LINKS "old 'result' gc roots"
echo ""

# ── 1c. Old home-manager generations (newest 3 kept) ──
echo -e "${CYAN}--- Home-manager gc roots (keeping newest 3) ---${NC}"
HM_COUNT=0
HM_LINKS=()
declare -A HM_GEN_LINKS=()
HM_GENS=()
for link in /nix/var/nix/gcroots/auto/*; do
    [ -e "$link" ] || continue
    target=$(readlink "$link" 2>/dev/null || true)
    # match home-manager-NNN-link that are NOT the current-home root
    case "$target" in *home-manager-*-link*)
        if ! echo "$target" | grep -q "current-home"; then
            gen=$(echo "$target" | grep -oP 'home-manager-\K[0-9]+(?=-link)' || echo "?")
            if [[ "$gen" =~ ^[0-9]+$ ]]; then
                HM_GENS+=("$gen")
                HM_GEN_LINKS[$gen]="$link|$target"
            fi
        fi
    esac
done
# keep the newest 3 generations, mark older ones for removal
HM_KEEP=3
if [ "${#HM_GENS[@]}" -gt "$HM_KEEP" ]; then
    mapfile -t HM_SORTED < <(printf '%s\n' "${HM_GENS[@]}" | sort -n -r)
    for gen in "${HM_SORTED[@]:$HM_KEEP}"; do
        IFS='|' read -r link target <<< "${HM_GEN_LINKS[$gen]}"
        size=$(nix path-info -S "$target" 2>/dev/null | awk '{print $2}' || echo "?")
        echo -e "  ${YELLOW}[gen $gen]${NC} $(basename "$link") -> $target (${size})"
        HM_COUNT=$((HM_COUNT + 1))
        HM_LINKS+=("$link")
    done
fi
if [ "$HM_COUNT" -eq 0 ]; then
    echo "  (none)"
fi
prompt_remove HM_LINKS "old home-manager gc roots"
echo ""

# ── 1d. Top large roots summary ──
echo -e "${CYAN}--- Top GC roots by closure size ---${NC}"
TOP_ROOTS=$( {
    for link in /nix/var/nix/gcroots/auto/*; do
        [ -e "$link" ] || continue
        target=$(readlink "$link" 2>/dev/null || true)
        [ -e "$target" ] || continue
        nix path-info -S "$target" 2>/dev/null || true
    done | sort -t$'\t' -k2 -hr | head -10
} || true )
while IFS=$'\t' read -r path size; do
    [ -n "$path" ] || continue
    short=$(echo "$path" | sed 's|/nix/store/[a-z0-9]\+-||')
    echo -e "  ${size}\t$short"
done <<< "$TOP_ROOTS"
echo ""

# ─────────────────────────────────────────────
# 2. Rebuild (ensures we're on latest config)
# ─────────────────────────────────────────────
echo -e "${GREEN}═══ Rebuilding system ═══${NC}"
if [ "$DRY_RUN" = false ]; then
    # --sudo, not sudo_run: evaluation must run as the user (personal-website
    # input is fetched over SSH; root has no Forgejo key). Auth up front so the
    # "started" message appears once sudo is through.
    sudo -v
    echo -e "${CYAN}  [sudo] started: nixos-rebuild switch (may take a while)${NC}"
    nixos-rebuild switch --sudo --flake /home/freerat/config_flake
else
    echo "[DRY RUN] nixos-rebuild switch --sudo --flake /home/freerat/config_flake"
fi

# ─────────────────────────────────────────────
# 3. Garbage collection
# ─────────────────────────────────────────────
echo ""
echo -e "${GREEN}═══ Garbage collection ═══${NC}"

echo "--- GC dry run (user) ---"
nix-collect-garbage --dry-run 2>&1 | grep -E "store paths|would be" || true

echo "--- GC dry run (root) ---"
sudo_run "nix-collect-garbage --dry-run" nix-collect-garbage --dry-run | grep -E "store paths|would be" || true

if [ "$DRY_RUN" = false ]; then
    echo "--- collecting user garbage ---"
    nix-collect-garbage -d

    echo "--- collecting root garbage ---"
    if ask_yes_no "Also delete old system generations (removes rollback targets)?"; then
        sudo_run "nix-collect-garbage -d (deleting old system generations)" nix-collect-garbage -d
    else
        echo "  keeping system generations; collecting garbage they don't reference"
        sudo_run "nix-collect-garbage (root)" nix-collect-garbage
    fi
else
    echo "[DRY RUN] skipping actual GC"
fi

# ─────────────────────────────────────────────
# 4. Store optimisation
# ─────────────────────────────────────────────
echo ""
echo -e "${GREEN}═══ Store optimisation ═══${NC}"

echo "--- deduplicating (nix-store --optimise) ---"
if [ "$DRY_RUN" = false ]; then
    nix-store --optimise
else
    echo "[DRY RUN] nix-store --optimise"
fi

# New-style optimise may fail on stale .drv references; try anyway
echo "--- deduplicating (nix store optimise) ---"
if [ "$DRY_RUN" = false ]; then
    nix store optimise 2>&1 || echo -e "${YELLOW}  (new-style optimise failed — already covered by nix-store --optimise)${NC}"
else
    echo "[DRY RUN] nix store optimise"
fi

# ─────────────────────────────────────────────
# 4b. Store integrity verification (opt-in, slow)
# ─────────────────────────────────────────────
echo ""
echo -e "${GREEN}═══ Store integrity check ═══${NC}"
if [ "$DRY_RUN" = false ]; then
    if ask_yes_no "Verify store integrity (sudo nix-store --verify --check-contents — hashes the whole store, can take a long time)?"; then
        echo "--- verifying (this may take many minutes) ---"
        VERIFY_LOG=$(mktemp /tmp/nix-verify.XXXXXX.log)
        sudo_run "nix-store --verify --check-contents (may take many minutes)" nix-store --verify --check-contents >"$VERIFY_LOG" 2>&1 || true
        BAD_PATHS=$(grep -Ei "modified|mismatch|not valid|^error" "$VERIFY_LOG" || true)
        if [ -n "$BAD_PATHS" ]; then
            echo -e "${RED}Corrupted / invalid store paths detected:${NC}"
            echo "$BAD_PATHS"
            echo -e "  full log: $VERIFY_LOG"
            if ask_yes_no "Attempt auto-repair (sudo nix-store --verify --check-contents --repair — re-downloads/rebuilds bad paths)?"; then
                sudo_run "nix-store --verify --check-contents --repair (may take many minutes)" nix-store --verify --check-contents --repair
            else
                echo "  to repair manually later:"
                echo "    sudo nix-store --verify --check-contents --repair"
            fi
        else
            echo -e "  ${GREEN}store integrity OK${NC} (full log: $VERIFY_LOG)"
        fi
    else
        echo "  skipped"
    fi
else
    echo "[DRY RUN] skipping integrity check"
fi

# ─────────────────────────────────────────────
# 5. Final cleanup: remove broken gc roots
# ─────────────────────────────────────────────
BROKEN_REMOVED=0
for link in /nix/var/nix/gcroots/auto/*; do
    [ -e "$link" ] || continue
    target=$(readlink "$link" 2>/dev/null || true)
    if [ ! -e "$target" ]; then
        echo -e "${YELLOW}Removing broken gc root: $link${NC}"
        if [ "$DRY_RUN" = false ]; then
            sudo_run "rm broken gc root $link" rm "$link"
        fi
        BROKEN_REMOVED=$((BROKEN_REMOVED + 1))
    fi
done
if [ "$BROKEN_REMOVED" -gt 0 ] && [ "$DRY_RUN" = false ]; then
    echo "  re-running root GC after broken root removal..."
    sudo_run "nix-collect-garbage (root)" nix-collect-garbage
fi

# ─────────────────────────────────────────────
# 5b. Disk health (opt-in: --disk)
# ─────────────────────────────────────────────
# Runs after GC on purpose: deleting files does not tell an SSD the blocks
# are free, only TRIM does. A cheap SSD that was filled up and then cleaned
# stays slow (huge iowait, tens of ms per write) until it is trimmed.
if [ "$DISK_CHECK" = true ]; then
    echo ""
    echo -e "${GREEN}═══ Disk health ═══${NC}"

    # The physical disk behind /nix/store (walks through partitions, LUKS, LVM).
    STORE_SRC=$(findmnt -n -o SOURCE --target /nix/store | sed 's/\[.*\]$//')
    STORE_DISK=$(lsblk -n -r -s -o NAME,TYPE "$STORE_SRC" 2>/dev/null | awk '$2=="disk"{print $1; exit}')
    echo -e "Store filesystem: ${YELLOW}$STORE_SRC${NC} on disk ${YELLOW}/dev/${STORE_DISK:-?}${NC}"
    df -h --output=size,used,avail,pcent /nix/store | sed 's/^/  /'

    echo "--- TRIM (fstrim -av) ---"
    if [ "$DRY_RUN" = false ]; then
        sudo_run "fstrim -av (may take minutes on a slow SSD)" fstrim -av \
            || echo -e "${YELLOW}  fstrim failed (filesystem or disk may not support discard)${NC}"
    else
        sudo_run "fstrim -av --dry-run" fstrim -av --dry-run || true
    fi

    echo "--- SMART (smartctl) ---"
    if [ -z "$STORE_DISK" ]; then
        echo -e "${YELLOW}  could not find the disk behind $STORE_SRC; skipping SMART${NC}"
    else
        SMARTCTL=$(command -v smartctl || true)
        if [ -z "$SMARTCTL" ]; then
            echo "  smartctl not installed; fetching smartmontools from nixpkgs..."
            SM_OUT=$(nix build --no-link --print-out-paths nixpkgs#smartmontools 2>/dev/null | head -1 || true)
            [ -n "$SM_OUT" ] && SMARTCTL="$SM_OUT/bin/smartctl"
        fi
        if [ -z "$SMARTCTL" ] || [ ! -x "$SMARTCTL" ]; then
            echo -e "${RED}  could not get smartctl; skipping SMART${NC}" >&2
        else
            SMART_LOG=$(mktemp /tmp/smartctl.XXXXXX.log)
            # smartctl's exit code is a bitmask; non-zero also means "attribute
            # past threshold", so read it rather than letting set -e abort.
            SMART_RC=0
            sudo_run "smartctl -a /dev/$STORE_DISK" "$SMARTCTL" -a "/dev/$STORE_DISK" >"$SMART_LOG" 2>&1 || SMART_RC=$?
            grep -E "^(Device Model|Model Number|Serial Number|User Capacity|Total NVM Capacity)" "$SMART_LOG" | sed 's/^/  /' || true
            grep -E "overall-health|SMART Health Status" "$SMART_LOG" | sed 's/^/  /' || true
            # Key wear / failure indicators (SATA attribute table + NVMe health log)
            grep -E -i "Reallocated_Sector|Reallocated_Event|Current_Pending|Offline_Uncorrectable|Reported_Uncorrect|UDMA_CRC_Error|Wear_Leveling|Media_Wearout|Percent_Lifetime|Percentage Used|Available Spare|Media and Data Integrity|Error Information Log Entries|Power_On_Hours|Power On Hours|Total_LBAs_Written|Data Units Written|Unsafe Shutdowns" "$SMART_LOG" \
                | sed 's/^/  /' || true
            if (( SMART_RC & 8 )); then
                echo -e "${RED}  SMART: disk reports FAILING status — back up now and plan a replacement${NC}"
            elif (( SMART_RC & (16 | 32 | 64 | 128) )); then
                echo -e "${YELLOW}  SMART: attributes past threshold or errors logged (exit code $SMART_RC) — read the full log${NC}"
            elif (( SMART_RC & (1 | 2 | 4) )); then
                echo -e "${YELLOW}  SMART: could not read the device fully (exit code $SMART_RC)${NC}"
            else
                echo -e "  ${GREEN}SMART: no problems reported${NC}"
            fi
            echo "  full report: $SMART_LOG"
        fi
    fi
fi

# ─────────────────────────────────────────────
# 6. Results
# ─────────────────────────────────────────────
echo ""
echo -e "${GREEN}═══ Results ═══${NC}"
du -sh /nix/store || true
echo ""
echo -e "${CYAN}Tips:${NC}"
echo "  Run with --dry-run / -n to audit without changes"
echo "  Stale 'result' symlinks in project dirs create GC roots; delete them when done:"
echo "    find ~/project -name result -o -name 'result-*' | head -10"
echo "  Old home-manager gc roots in /nix/var/nix/gcroots/auto/ can be removed with:"
echo "    sudo rm /nix/var/nix/gcroots/auto/<hash>"
echo "  To see all gc roots: nix-store --gc --print-roots"
