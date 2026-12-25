#!/bin/bash
# Ставит на этот сервер дополнение из запечатанного архива. Архив лежит рядом с этим файлом, без ключа он бесполезен:
# ключ стоит только в команде, которую получил владелец сервера.
#   1. смотрит, подходит ли сервер;
#   2. скачивает архив и сверяет его сумму (сумма самого этого файла стоит в команде);
#   3. распечатывает архив ключом;
#   4. запускает установку, которая лежит внутри.
# До четвёртого шага на сервере ничего не меняется. Команду можно повторять: оборванная установка продолжится,
# законченная обновится. Каждый запуск убирает за собой.
set -u
PLACE=https://raw.githubusercontent.com/hshshzhwhha181-ctrl/VPN/claude/funny-cannon-kz7f81/box
BOX=box-3637d025.bin
SUM=3637d0254455bbaa42e1e813e6651376ed7bad2bb7ffeb4921a279349215dfc5       # сумма архива
INSIDE=70ba1b1282a6b67402e26b9aebc7ad6f716380ba35d240f51b5e8b1c13db038a # сумма того, что в нём
MB=66

# ---- слова на экране ----
# На экране самого сервера часто нет русских букв. Тогда нужен другой шрифт, а если его нет, пишем латиницей.
latin=${latin:-}
if [ -z "$latin" ]; then
  latin=0
  case $(readlink "/proc/$$/fd/1") in /dev/tty[0-9]* | /dev/console)
    latin=1
    for f in CyrSlav-Fixed16 Uni2-Fixed16; do
      if setfont -C "$(readlink "/proc/$$/fd/1")" "/usr/share/consolefonts/$f.psf.gz" 2> /dev/null; then latin=0; break; fi
    done ;;
  esac
  export latin
fi
show() { # окно могли закрыть: это не ошибка
  local p x=''
  if [ "$latin" = 1 ]; then
    for p in а:a б:b в:v г:g д:d е:e ё:e ж:zh з:z и:i й:y к:k л:l м:m н:n о:o п:p р:r с:s т:t у:u ф:f х:kh ц:ts ч:ch ш:sh щ:sch ъ: ы:y ь: э:e ю:yu я:ya \
      А:A Б:B В:V Г:G Д:D Е:E Ё:E Ж:Zh З:Z И:I Й:Y К:K Л:L М:M Н:N О:O П:P Р:R С:S Т:T У:U Ф:F Х:Kh Ц:Ts Ч:Ch Ш:Sh Щ:Sch Ы:Y Ь: Э:E Ю:Yu Я:Ya '«:"' '»:"'; do
      x+="s/${p%:*}/${p##*:}/g;"
    done
  fi
  LC_ALL=C sed "$x" 2> /dev/null || true
}
say() { printf '%s\n' "$@" | show; }
stop() { # что не так, что делать
  nodots
  say '' "НЕ ПОЛУЧИЛОСЬ: $1" "${untouched:-На сервере ничего не изменено, VPN работает как работал.}" "Что делать: $2" ''
  exit 1
}
dots() { (while sleep 5 && kill -0 $$; do printf .; done) 2> /dev/null 9>&- & dotting=$!; } # видно, что работа идёт
nodots() { [ -z "${dotting:-}" ] || { kill -9 "$dotting"; wait "$dotting"; echo; } 2> /dev/null; dotting=''; }

work=/root/.box secrets=/run/box # секреты лежат только в памяти
retry='Вставьте ту же команду ещё раз. Если повторится, пришлите снимок этого экрана тому, кто дал команду.'

fetch() {
  local code
  for _ in 1 2 3 4 5 6; do # оборвалось: дальше с того же места
    code=$(curl -sSL --connect-timeout 20 --speed-time 30 --speed-limit 1000 -C - -o "$work/box" -w '%{http_code}' "$PLACE/$BOX" 2> /dev/null)
    case $?:$code in
      0:2*) return 0 ;;
      *:404) stop "этой версии в сети больше нет." "Попросите новую команду." ;;
      0:* | 33:* | 36:*) rm -f "$work/box" ;; # вместо архива пришла страница, или продолжить нельзя
    esac
    sleep 3
  done
  stop "архив не скачался, у сервера нет связи с сайтом, где он лежит." "Подождите несколько минут и вставьте ту же команду ещё раз."
}
unseal() { openssl enc -d -aes-256-cbc -pbkdf2 -iter 100000 -pass fd:3 -in "$work/box" 3<<< "$key" 2> /dev/null; }

forget() { # команда с ключом не остаётся ни на экране, ни в истории, даже если раньше вставили только её половину
  local h=/root/.bash_history
  [ "$0" != .box.0 ] || rm -f .box .box. .box.? .box.su .box.sum # от обрывков команды остаются имена короче
  [ ! -t 1 ] || printf '\033[H\033[2J\033[3J'
  if grep -qsF "$PLACE/box-" $h; then cp -p $h $h.box && { grep -vF "$PLACE/box-" $h > $h.box; mv $h.box $h; }; fi
}

main() {
  local key='' v free p
  umask 077
  forget
  [ "$(id -u)" = 0 ] || stop "нужны права администратора." "Войдите на сервер как root и вставьте команду снова."
  [ -t 0 ] || IFS= read -r -t 20 key || true
  [[ $key =~ ^[a-z2-9]{28}$ ]] || stop "ключ в конце команды повреждён." "Скопируйте команду целиком, от первого знака до последнего, и вставьте снова."
  # shellcheck source=/dev/null
  v=$(. /etc/os-release && echo "$ID ${VERSION_ID:-0}")
  [[ $v =~ ^ubuntu\ (2[4-9]|[3-9][0-9])\. ]] || stop "нужна система Ubuntu 24.04 или новее, а здесь: $v." "Проверьте, та ли это машина. Если та, пришлите снимок экрана."
  [ "$(uname -m)" = x86_64 ] || stop "процессор $(uname -m) не подходит, нужен x86_64." "Пришлите снимок экрана."
  for p in curl openssl tar sha256sum flock ss systemctl systemd-creds mkfs.ext4 losetup; do
    command -v $p > /dev/null || stop "на сервере нет программы $p." "Пришлите снимок экрана."
  done
  exec 9> /run/box.lock
  flock -n 9 || stop "установка уже идёт, в другом окне или с прошлого раза." "Подождите две минуты и вставьте ту же команду ещё раз."
  trap 'rm -rf "$work" "$secrets"' EXIT
  trap '' HUP # окно закрыли: работа идёт дальше
  rm -rf "$work" "$secrets"
  free=$(df -Pm /root | awk 'NR == 2 { print $4 }')
  [ "$free" -ge $((MB * 4 + 100)) ] || stop "мало места на диске: свободно $free МБ." "Освободите место и вставьте ту же команду ещё раз."
  mkdir "$work" "$secrets"

  say '' "Скачиваю, $MB МБ..."
  dots
  fetch
  [ "$(sha256sum < "$work/box")" = "$SUM  -" ] || stop "архив пришёл повреждённым." "$retry"
  [ "$(unseal | sha256sum)" = "$INSIDE  -" ] || stop "ключ в конце команды не подходит к архиву." "Скопируйте команду целиком и вставьте снова."
  unseal | tar -x --no-same-owner -C "$work" --exclude=./secret && unseal | tar -x --no-same-owner -C "$secrets" ./secret || stop "архив не распаковался." "$retry"
  rm "$work/box"
  nodots
  export work secrets PLACE
  trap : INT TERM # прервали: решает установка, она сначала всё вернёт на место
  bash "$work/inside.sh" < /dev/null
}
main; exit # всё прочитано до того, как что-то началось: половина файла не запустится
