#!/usr/bin/env bash
# อัปเดต NAE บน khosoffice ด้วยคำสั่งเดียว (รันบนเซิร์ฟเวอร์ ในโฟลเดอร์โปรเจกต์ หรือเรียกด้วย path เต็ม)
#
#   bash scripts/deploy.sh             ดูสิ่งที่จะเปลี่ยน ถามยืนยัน แล้วอัปเดต
#   bash scripts/deploy.sh --dry-run   แสดงสิ่งที่จะทำ ไม่เปลี่ยนอะไร
#   bash scripts/deploy.sh --yes       ไม่ถามยืนยัน (ใช้เมื่อไม่ได้รันในเทอร์มินัล)
#   bash scripts/deploy.sh --force     ทำต่อแม้ไม่มี commit ใหม่ (build + restart ใหม่)
#   bash scripts/deploy.sh --rollback  กลับไปเวอร์ชันก่อน deploy ครั้งล่าสุด
#
# ลำดับ: ตรวจเครื่อง -> ดึงโค้ด -> ตรวจ config -> build ลงโฟลเดอร์ใหม่ -> สลับ dist -> restart -> ตรวจผล
# build ล้มเหลว หรือ config ไม่ครบ จะหยุดก่อน restart และหน้าเว็บเดิมยังใช้ได้อยู่
set -euo pipefail

PROJECT_DIR="${NAE_DEPLOY_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REMOTE=origin
BRANCH=main
PM2="${NAE_PM2:-pm2}"
BACKUP_DIR="${NAE_BACKUP_DIR:-$HOME}"
HEALTH_URL="${NAE_HEALTH_URL:-http://127.0.0.1:3005/api/health}"
FRONTEND_URL="${NAE_FRONTEND_URL:-http://127.0.0.1:5174/}"
HEALTH_TIMEOUT="${NAE_HEALTH_TIMEOUT:-90}"
PROCESSES="nae-frontend nae-server nae-worker"

ASSUME_YES=0
DRY_RUN=0
FORCE=0
ROLLBACK=0
WARNINGS=0

say()  { printf '%s\n' "$*"; }
step() { printf '\n▶ %s\n' "$*"; }
ok()   { printf '  ✅ %s\n' "$*"; }
warn() { printf '  ⚠️  %s\n' "$*"; WARNINGS=$((WARNINGS + 1)); }
die()  { printf '\n❌ %s\n' "$*" >&2; exit 1; }

usage() { sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; }

for arg in "$@"; do
    case "$arg" in
        --yes|-y) ASSUME_YES=1 ;;
        --dry-run) DRY_RUN=1 ;;
        --force) FORCE=1 ;;
        --rollback) ROLLBACK=1 ;;
        -h|--help) usage; exit 0 ;;
        *) die "ไม่รู้จักตัวเลือก: $arg (ดู --help)" ;;
    esac
done

cd "$PROJECT_DIR"
[ -d .git ] || die "ไม่พบโฟลเดอร์ .git ใน $PROJECT_DIR"

# One deploy at a time.
LOCK_DIR=".git/deploy.lock"
mkdir "$LOCK_DIR" 2>/dev/null || die "มีการ deploy อื่นกำลังทำงานอยู่ (ถ้าแน่ใจว่าไม่มี ให้ลบ $PROJECT_DIR/$LOCK_DIR)"
trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT

confirm() {
    [ "$ASSUME_YES" = 1 ] && return 0
    [ -t 0 ] || die "ไม่ได้รันในเทอร์มินัล ต้องใส่ --yes เพื่อยืนยัน"
    local answer
    read -r -p "$1 [y/N] " answer
    case "$answer" in y|Y|yes|YES) return 0 ;; *) say "ยกเลิก ไม่มีอะไรเปลี่ยน"; exit 0 ;; esac
}

# ---- checks ------------------------------------------------------------------

health_ok() {
    curl -fsS -m 5 "$HEALTH_URL" 2>/dev/null | node -e '
        let s = ""; process.stdin.on("data", c => s += c).on("end", () => {
            try { const d = JSON.parse(s); process.exit(d.success === true && d.database && d.database.tracker && d.database.hosxp ? 0 : 1); }
            catch { process.exit(1); }
        });'
}

wait_for_health() {
    local waited=0
    while [ "$waited" -lt "$HEALTH_TIMEOUT" ]; do
        if health_ok; then return 0; fi
        sleep 1
        waited=$((waited + 1))
    done
    return 1
}

processes_online() {
    "$PM2" jlist 2>/dev/null | NAE_PROCESSES="$PROCESSES" node -e '
        let s = ""; process.stdin.on("data", c => s += c).on("end", () => {
            let list; try { list = JSON.parse(s.slice(s.indexOf("["))); } catch { console.log("อ่านรายการ pm2 ไม่ได้"); process.exit(1); }
            const bad = process.env.NAE_PROCESSES.split(" ").filter(name => !list.some(p => p.name === name && p.pm2_env && p.pm2_env.status === "online"));
            if (bad.length) { console.log("ไม่ online: " + bad.join(", ")); process.exit(1); }
        });'
}

env_value() { grep -E "^$1=" .env 2>/dev/null | tail -n 1 | cut -d= -f2- | tr -d '\r"' | sed 's/^ *//; s/ *$//'; }

verify_deploy() {
    step "ตรวจผลหลัง restart"
    if wait_for_health; then ok "server ตอบ health และฐานข้อมูลต่อได้ทั้งสองตัว"; else return 1; fi
    local detail
    if detail=$(processes_online); then ok "process ของ NAE online ครบ ($PROCESSES)"; else say "  ❌ $detail"; return 1; fi
    if curl -fsS -m 10 -o /dev/null "$FRONTEND_URL"; then ok "หน้าเว็บ (frontend) ตอบ"; else say "  ❌ หน้าเว็บไม่ตอบที่ $FRONTEND_URL"; return 1; fi

    # Not fatal: the site works without it, but the limit on the public hostname would not.
    local restricted host code
    restricted=$(env_value RESTRICTED_HOSTS)
    host=$(printf '%s' "${restricted%%,*}" | tr -d ' ')
    if [ -n "$host" ]; then
        code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' -H "Host: $host" "$HEALTH_URL" || true)
        if [ "$code" = "404" ]; then ok "ข้อจำกัดของโดเมน $host ทำงาน (health ได้ 404)"; else warn "โดเมน $host ยังไม่ถูกจำกัด (health ได้ $code ควรเป็น 404) ตรวจ RESTRICTED_HOSTS"; fi
        code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' -X POST -H "Host: $host" -H 'Content-Type: application/json' -d '{"events":[]}' "${HEALTH_URL%/health}/line/webhook" || true)
        case "$code" in
            401) ok "LINE webhook ผ่านโดเมน $host ใช้ได้ (ปฏิเสธคำขอไม่มีลายเซ็น)" ;;
            503) warn "LINE webhook ตอบ 503: ยังไม่ได้ตั้ง LINE_CHANNEL_SECRET" ;;
            *)   warn "LINE webhook ผ่านโดเมน $host ตอบ $code (ควรเป็น 401)" ;;
        esac
    fi
    return 0
}

fail_after_restart() {
    printf '\n❌ ตรวจผลไม่ผ่านหลัง restart\n' >&2
    say "   ดู log: pm2 logs nae-server --lines 60 --nostream" >&2
    say "   ย้อนกลับ: bash scripts/deploy.sh --rollback" >&2
    exit 1
}

# ---- steps -------------------------------------------------------------------

package_files_changed() { [ -n "$(git diff --name-only "$1" "$2" -- package.json pnpm-lock.yaml)" ]; }

install_if_needed() {
    if package_files_changed "$1" "$2"; then
        step "ติดตั้ง dependencies (package.json เปลี่ยน)"
        npm install --no-audit --no-fund
        ok "ติดตั้งเสร็จ"
    fi
}

check_config() {
    step "ตรวจค่า .env"
    if NODE_ENV=production node scripts/check-config.js; then ok "config พร้อมใช้งาน"; else die "ค่า .env ไม่ครบ ยังไม่ได้ build หรือ restart (แก้ .env แล้วรันใหม่ หรือ --rollback เพื่อย้อนโค้ด)"; fi
}

# Build into dist.new and swap, so a failed build never touches the running site.
build_and_swap() {
    step "build หน้าเว็บ"
    rm -rf dist.new
    npm run build -- --outDir ../dist.new
    [ -f dist.new/index.html ] || die "build ไม่สมบูรณ์ (ไม่มี dist.new/index.html) หน้าเว็บเดิมยังไม่ถูกแตะ"
    rm -rf dist.prev
    if [ -d dist ]; then mv dist dist.prev; fi
    mv dist.new dist
    ok "สลับหน้าเว็บใหม่แล้ว (ชุดเดิมเก็บไว้ที่ dist.prev สำหรับย้อนกลับ)"
}

restart_all() {
    step "restart ระบบ"
    npm run pm2:restart
}

preflight() {
    step "ตรวจเครื่อง"
    for tool in git npm node curl "$PM2"; do command -v "$tool" >/dev/null 2>&1 || die "ไม่พบคำสั่ง $tool"; done
    [ "$(git rev-parse --abbrev-ref HEAD)" = "$BRANCH" ] || die "ต้องอยู่ที่ branch $BRANCH (ตอนนี้: $(git rev-parse --abbrev-ref HEAD))"
    local dirty
    dirty=$(git status --porcelain --untracked-files=no)
    if [ -n "$dirty" ]; then
        local backup="$BACKUP_DIR/nae-local-changes-$(date +%Y%m%d-%H%M).patch"
        die "มีไฟล์ที่ถูกแก้บนเซิร์ฟเวอร์ ไม่ deploy ทับ:
$dirty

ถ้าเป็นไฟล์ที่ไม่ได้ใช้ (เช่น lock ของ pnpm เพราะเซิร์ฟเวอร์ใช้ npm) ให้สำรองแล้วคืนไฟล์ แล้วรัน deploy.sh ใหม่:
  cd $PROJECT_DIR
  git diff > $backup
  git checkout -- .
ถ้าไม่แน่ใจว่าไฟล์ไหนสำคัญ อย่าเพิ่งคืน ให้ส่งรายการข้างบนให้ผู้ดูแลโค้ดดูก่อน"
    fi
    [ -f .env ] || die "ไม่พบไฟล์ .env"
    if [ -n "$(tail -c 1 .env)" ]; then printf '\n' >> .env; ok ".env ไม่มีขึ้นบรรทัดใหม่ท้ายไฟล์ เติมให้แล้ว (กันค่าติดกัน)"; fi
    ok "พร้อม (branch $BRANCH, ไม่มีไฟล์ที่ถูกแก้)"
}

office_hours_note() {
    [ -n "${NAE_DEPLOY_ANYTIME:-}" ] && return 0
    local dow hour
    dow=$(TZ=Asia/Bangkok date +%u)
    hour=$(TZ=Asia/Bangkok date +%H)
    if [ "$dow" -le 5 ] && [ "$((10#$hour))" -ge 7 ] && [ "$((10#$hour))" -lt 17 ]; then
        warn "ตอนนี้อยู่ในเวลาราชการ: restart ทำให้เว็บตอบ 502 สั้นๆ และข้อความ LINE ที่เข้ามาตอนนั้นอาจหาย ควรทำนอกเวลาที่มีคนใช้เยอะ"
    fi
}

# ---- rollback ----------------------------------------------------------------

do_rollback() {
    preflight
    [ -f .git/deploy-previous ] || die "ไม่มีข้อมูลเวอร์ชันก่อนหน้า (ยังไม่เคย deploy ด้วยสคริปต์นี้)"
    local previous current
    previous=$(cat .git/deploy-previous)
    current=$(git rev-parse HEAD)
    [ "$previous" != "$current" ] || die "ย้อนไม่ได้: เวอร์ชันปัจจุบันคือเวอร์ชันก่อนหน้าอยู่แล้ว"
    git cat-file -e "$previous^{commit}" 2>/dev/null || die "ไม่พบ commit $previous ในเครื่อง"
    step "จะย้อนกลับ"
    say "  จาก $(git log -1 --format='%h %s' "$current")"
    say "  ไป  $(git log -1 --format='%h %s' "$previous")"
    office_hours_note
    [ "$DRY_RUN" = 1 ] && { say; say "(dry-run: ไม่ได้เปลี่ยนอะไร)"; exit 0; }
    confirm "ย้อนกลับและ restart?"
    git reset --hard "$previous"
    printf '%s\n' "$current" > .git/deploy-previous
    install_if_needed "$current" "$previous"
    if [ -d dist.prev ]; then
        step "คืนหน้าเว็บชุดก่อนหน้า"
        rm -rf dist.bad
        mv dist dist.bad 2>/dev/null || true
        mv dist.prev dist
        rm -rf dist.bad
        ok "คืน dist ชุดเดิมแล้ว"
    else
        build_and_swap
    fi
    restart_all
    verify_deploy || fail_after_restart
    say; say "✅ ย้อนกลับเสร็จที่ $(git log -1 --format='%h %s')"
    exit 0
}

# ---- deploy ------------------------------------------------------------------

[ "$ROLLBACK" = 1 ] && do_rollback

preflight

step "ตรวจสิ่งที่จะเปลี่ยน"
git fetch --quiet "$REMOTE" "$BRANCH"
OLD=$(git rev-parse HEAD)
NEW=$(git rev-parse "$REMOTE/$BRANCH")
git merge-base --is-ancestor "$OLD" "$NEW" || die "โค้ดบนเซิร์ฟเวอร์ไม่ใช่ส่วนหน้าของ $REMOTE/$BRANCH (มี commit ที่ไม่อยู่ใน GitHub) ไม่ deploy ทับ"
if [ "$OLD" = "$NEW" ]; then
    ok "โค้ดเป็นเวอร์ชันล่าสุดอยู่แล้ว ($(git log -1 --format='%h %s' "$OLD"))"
    [ "$FORCE" = 1 ] || { say "   ไม่มีอะไรต้องอัปเดต (ใช้ --force ถ้าต้องการ build และ restart ใหม่)"; exit 0; }
else
    say "  commit ใหม่ที่จะได้รับ:"
    git log --format='    %h %s' --no-decorate "$OLD..$NEW" | head -n 20
    say "  ไฟล์ที่เปลี่ยน: $(git diff --name-only "$OLD" "$NEW" | wc -l | tr -d ' ') ไฟล์"
    package_files_changed "$OLD" "$NEW" && say "  - package.json เปลี่ยน: จะติดตั้ง dependencies ด้วย"
    [ -n "$(git diff --name-only "$OLD" "$NEW" -- ecosystem.config.cjs)" ] && say "  - ecosystem.config.cjs เปลี่ยน: ถ้าเพิ่ม/เปลี่ยนชื่อ process อาจต้องใช้ pm2 start เอง"
fi
office_hours_note

if [ "$DRY_RUN" = 1 ]; then
    say; say "(dry-run: ไม่ได้เปลี่ยนอะไร) ถ้าจริงจะทำ: pull -> ตรวจ config -> build -> สลับ dist -> restart -> ตรวจผล"
    exit 0
fi
confirm "อัปเดตและ restart ตอนนี้?"

step "ดึงโค้ด"
printf '%s\n' "$OLD" > .git/deploy-previous
git merge --ff-only --quiet "$REMOTE/$BRANCH" 2>/dev/null || [ "$OLD" = "$NEW" ] || die "ดึงโค้ดไม่สำเร็จ"
ok "ตอนนี้อยู่ที่ $(git log -1 --format='%h %s')"

install_if_needed "$OLD" "$NEW"
check_config
build_and_swap
restart_all
verify_deploy || fail_after_restart

say
if [ "$WARNINGS" -gt 0 ]; then say "✅ deploy เสร็จที่ $(git log -1 --format='%h %s') (มีข้อควรตรวจ $WARNINGS ข้อด้านบน)"; else say "✅ deploy เสร็จที่ $(git log -1 --format='%h %s')"; fi
say "   ลองต่อ: เปิดหน้าเว็บ, ส่ง 'นำเข้าข้อมูล' ใน LINE | ย้อนกลับ: bash scripts/deploy.sh --rollback"
