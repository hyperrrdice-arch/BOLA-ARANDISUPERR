# Menjalankan App Bola di VPS sementara

**Status kandidat** · Cabang `feat/vps-portability`. Untuk pindah VPS cukup bawa akses ke penyimpanan privat, checksum bootstrap tepercaya, konfigurasi aplikasi dan kendali domain. Image, skrip dan snapshot harus sudah tersimpan di luar VPS. Ketika semua VPS mati, web dan seluruh job berhenti.

## Apa yang perlu dijaga

- Hanya satu VPS boleh menulis. Pastikan melalui panel penyedia bahwa mesin lama sudah mati atau seluruh jalur penulisannya sudah berhenti dan tidak bisa menyala sendiri. Operator menyatakan keputusan itu memakai `--confirm-source-off` saat menjalankan perintah. Kunci lokal, DNS dan Drive tidak membuktikan mesin lain sudah mati.
- Rilis berisi image Linux amd64 dengan Node 24, Supercronic dan input kalibrasi, serta paket skrip host. Gunakan revisi yang lulus CI, image hasil build revisi tersebut dan ID rilis unik. Catatan `git_sha` berasal dari HEAD checkout saat membuat rilis. Identitas image diperiksa secara terpisah. Checksum bootstrap harus disimpan di luar folder unggahan.
- Snapshot lengkap berisi delapan SQLite, registry, tautan pertandingan, manifest model dan artefak, serta jurnal jika sudah ada. Laporan sementara di `tasks/`, seluruh checkout, kandidat penelitian lain, sertifikat TLS, konfigurasi privat dan rahasia rclone tidak ikut. Backup workspace dan arsip ledger dua DB tetap terpisah. Jangan menumpuk keduanya ke snapshot lengkap.
- Pakai folder Drive privat baru dengan satu pengelola. Batasi akses tulis. Checksum mendeteksi kerusakan dan perbedaan isi. Jika pihak lain dapat mengganti arsip beserta semua checksum, perlu verifikasi melalui catatan pemilik di luar Drive.

## 1. Siapkan host

Gunakan Linux amd64, jam sistem tersinkron, Python 3.12, Bash, curl, rclone, Docker Engine dan Compose v2 yang mendukung `env_file.format: raw`. Gunakan operator non-root dengan izin menjalankan Docker dan direktori privat miliknya. Konfigurasi target mengasumsikan pemetaan UID/GID standar Docker Linux untuk bind mount. Pengujian Podman rootless dibatasi untuk build, transfer paket dan latihan offline. Perintah Compose di bawah ditujukan ke Docker.

```bash
umask 077
export BOLA_HOME="$HOME/bola-runtime"
export BOLA_REMOTE="driveprivat:bola-runtime"
mkdir -m 700 -p "$BOLA_HOME"
rclone lsf "$BOLA_REMOTE" --dirs-only
```

Buat folder privat lebih dahulu, konfigurasi remote rclone milik operator dan pastikan bisa diakses juga oleh cron host. Untuk latihan lokal saja, pakai `BOLA_REMOTE=":local:$HOME/bola-latihan"` setelah membuat folder kosong itu. Salinan lokal akan hilang bersama VPS. Tempatkan `BOLA_HOME` di luar checkout dan terpisah dari remote. Sediakan ruang untuk image Docker, unduhan, data aktif, satu salinan pra-startup per aktivasi, satu set latihan serta outbox saat transfer tertunda. Periksa ruang pada filesystem Docker juga.

Sediakan `$BOLA_HOME/.env.local` mode 0600 lewat saluran privat. Tulis satu `NAMA=nilai` per baris, tanpa tanda kutip atau ekspansi shell. `plan` menampilkan nama pengaturan yang belum terisi. Siapkan `NINE_ROUTER_BASE_URL`, `NINE_ROUTER_API_KEY`, `STATS_API_KEY` dan `RAPIDAPI_1XBET_KEY`. `FOOTBALL_DATA_API_TOKEN` dipakai untuk hasil football-data.org dan `APIFOOTBALL_API_KEY` untuk odds. Gunakan URL layanan yang dapat dicapai dari container. Jangan menaruh kredensial Drive atau socket Docker di dalam container.

**Mode feed gratis.** Jika host hanya memakai feed gratis, buat `$BOLA_HOME/.env.local` privat (0600) berisi tepat satu baris `BOLA_FEED_PROFILE=free`. Pastikan `plan` melaporkan profil `free`. Layanan tambahan dalam `unconfigured` tetap tanpa akses. Refresh gratis dan FIX-4 mengikuti jadwal. Impor football-data.org dan odds API-Football menunggu token, sehingga kesegaran dapat tetap `degraded`. Batasi akses publik pada halaman dan API yang dipakai antarmuka. Untuk beralih ke layanan berbayar, ganti profil dengan konfigurasi provider lengkap saat layanan berhenti.

## 2. Siapkan rilis satu kali di mesin build

Dari checkout bersih revisi yang diuji, gunakan ID huruf kecil, angka, titik, strip atau garis bawah, maksimum 63 karakter. Simpan hasil `publish` termasuk `bootstrap_sha256` di tempat tepercaya milik pemilik.

```bash
release="r-$(git rev-parse --short=12 HEAD)"
docker build -t "localhost/bola-build:$release" .
./deploy.sh publish --release "$release" --image "localhost/bola-build:$release"
```

Jika transfer rilis gagal, ulangi perintah yang sama dengan ID dan image yang sama. Komponen rilis dibuat di `$BOLA_HOME/releases/` dan diunggah ke `releases/ID/`. Perubahan isi memerlukan ID baru. Image dipasang dengan tag lokal khusus setelah dimuat di host tujuan. Jangan memakai ID yang sudah ditempati image lain.

## 3. Buat generasi pertama atau pindah dari mesin aktif

**Pertama kali dari instalasi lama.** Pastikan semua penulis berhenti, termasuk web, scheduler, cron lama, watchdog dan restart otomatis. Siapkan satu direktori sumber dengan `storage/` berisi delapan DB cocok serta `data/` milik instalasi yang sama. Sertakan `state/jobs.json` bila ada. Periksa waktu aktual data sumber. Waktu impor menandai pembekuan salinan dan tidak membuktikan data sebelum itu mutakhir. Gunakan remote tanpa riwayat snapshot untuk impor awal.

```bash
./migrate.sh import --source "$HOME/bola-sumber" --release "$release" --confirm-source-off
```

**Setiap kali pindah dari instalasi portabel.** Jalankan dari bootstrap tepercaya di A. Gunakan lingkungan host A.

```bash
./deploy.sh status
./migrate.sh prepare
./deploy.sh status
```

Tunggu laporan `final: true`, ID generasi, waktu WIB, hitungan, dan status `retired` tanpa antrean. Simpan ID. Bila transfer terputus, pertahankan VPS beserta outbox dan jalankan `./migrate.sh retry`. Jika yang tertunda awalnya backup rutin, selesaikan retry lalu jalankan `prepare`. Bila belum ada antrean dan proses berhenti sebelum snapshot, periksa layanan dan ulangi `prepare`. Jangan hapus A sebelum bukti lengkap dan latihan restore berhasil. Pada kehilangan mendadak, transaksi sesudah snapshot terverifikasi terakhir berisiko hilang.

## 4. Pulihkan di mesin kosong tanpa Git

Lakukan bagian 1 di B, lalu ambil bootstrap untuk rilis yang tersimpan. Siapkan variabel `release` dan `bootstrap_sha256` dari catatan pemilik. Pastikan perintah berhenti jika verifikasi gagal.

```bash
set -euo pipefail
: "${release:?Isi ID rilis}" "${bootstrap_sha256:?Isi SHA-256 tepercaya}"
tools=$(mktemp -d "$HOME/bola-tools.XXXXXX")
cd "$tools"
rclone copyto "$BOLA_REMOTE/releases/$release/bootstrap.tar.gz" bootstrap.tar.gz
printf '%s  bootstrap.tar.gz\n' "$bootstrap_sha256" | sha256sum -c -
tar -xzf bootstrap.tar.gz
./deploy.sh plan
```

Bandingkan generasi terbaru, asal, usia, jam sistem, ruang, pengaturan, dan status A. Pilih ID secara eksplisit. Ulangi dengan bootstrap yang sesuai bila ID rilis snapshot berbeda.

```bash
: "${generation:?Isi ID snapshot dari plan}"
./deploy.sh restore --snapshot "$generation"
./deploy.sh rehearse
./deploy.sh status
```

`restore` hanya menerima direktori tanpa instalasi. Data ditempatkan di `live/` setelah verifikasi arsip dan isi, skema minimum, integritas, foreign key, relasi pilihan–paket per pertandingan, hitungan dan model. Catatan perbandingan ada di `restored.json`. `rehearse` membuat salinan lain untuk uji dengan jaringan dimatikan, tanpa kunci, port publik atau scheduler. Verifikasi mencakup crontab, startup offline, `/healthz`, `/pertandingan`, `/pilihan` dan `/bukti`. Status data offline akan terdegradasi.

Jika generasi terakhir rusak, pilih generasi sebelumnya untuk latihan di direktori baru. Aktivasi menolak generasi tertinggal dan cabang riwayat yang bertentangan. Pertahankan keduanya, periksa selisih transaksi dan pulihkan riwayat yang disepakati ke remote privat terpisah sebelum melanjutkan.

## 5. Aktifkan satu penulis dan pantau

Pastikan A berhenti melalui panel penyedia. Untuk domain publik arahkan DNS dan periksa port 80/443. Caddy memerlukan akses untuk menarik image dan memperoleh sertifikat. Tanpa `--domain`, web tetap internal dan scheduler tetap aktif. Pilih satu cara saat aktivasi.

```bash
./deploy.sh activate --confirm-source-off --domain bola.example.com
./deploy.sh status
```

Pada kehilangan mendadak gunakan waktu UTC saat A dipastikan berhenti bila diketahui, misalnya dengan `--previous-host-stopped-at 2026-12-25T02:00:00Z`. Jika waktu tidak tersedia, pemulihan menandai rentang dari snapshot rutin sampai startup sebagai tidak pasti. Publikasi untuk kickoff dalam horizon keputusan lama ditahan. Pemulihan memeriksa intent lama, hasil, musim dan refresh terkini. Tidak ada odds atau keputusan FIX-4 buatan untuk jadwal lama. Periksa `recovery`, `possible_loss` dan `latest_jobs`. Kesehatan web, kelengkapan berkas dan kesegaran provider adalah tiga pemeriksaan terpisah. Laporan `recovery` merujuk ke startup terakhir. Untuk football-data.org, jika belum ada satu pun impor yang berhasil, permintaan awal dimulai lima hari sebelum startup. Jeda lebih lama tetap perlu peninjauan hasil yang belum terambil. Jika waktu impor berhasil tersedia, pemulihan mulai dari dua hari sebelum waktu tersebut. Kelengkapan hasil tetap bergantung pada provider.

Layanan disetel `restart: "no"`. Sesudah reboot pada mesin yang sama, jalankan `plan`, pastikan masih pemilik tunggal, lalu ulangi `activate` dengan konfigurasi yang sama. Data lokal tetap dipakai. Periksa HTTPS dari jaringan luar secara terpisah. Jika aktivasi gagal, semua transaksi dan salinan pra-startup dipertahankan. Periksa penyebabnya sebelum mengulang.

## 6. Jadwalkan backup di host aktif

Pakai satu penjadwal saja agar proses tidak berebut kunci. Timer memeriksa jadwal setiap 10 menit. Host yang baru dipulihkan akan melaporkan `host_inactive` sampai penulis diaktifkan. Jangan menyalakan penulis hanya untuk menguji backup.

### Menyalin distribusi offline pertama ke Drive privat

Siapkan rclone untuk akun operator dengan [prosedur resmi mesin tanpa browser](https://rclone.org/remote_setup/). Pastikan folder tujuan privat dan periksa ID folder dengan `rclone lsjson --stat`. Pada contoh ini `bola` adalah remote Drive dengan `root_folder_id` folder induk yang memuat `Staging`. Simpan konfigurasi di luar repo dan container, dalam direktori privat yang dapat ditulis operator untuk pembaruan otorisasi. Batasi izin berkas ke 0600.

Untuk instalasi pertama yang sudah memiliki `distribusi/releases` dan `distribusi/snapshots` lokal, gunakan bootstrap baru. Pilih generasi pertama tanpa induk. Periksa checksum distribusi dengan acuan tepercaya sebelum menyalinnya. Saat host sudah dipulihkan, ID snapshot harus cocok dengan generasi lokal.

```bash
export BOLA_HOME=/srv/bola/runtime
export BOLA_REMOTE=bola:Staging
rclone lsjson --stat "$BOLA_REMOTE"
: "${generation:?Isi ID snapshot awal yang sudah diverifikasi}"
./migrate.sh seed --source /srv/bola/distribusi --snapshot "$generation"
./deploy.sh plan
```

Perintah `seed` memeriksa kedua paket lokal, mengirim rilis lebih dulu, lalu snapshot, dan mengunduh ulang setiap file untuk verifikasi sebelum menerbitkan penanda selesai. Ulangi perintah yang sama bila transfer terputus. Jika riwayat sudah maju, pulihkan dari generasi yang telah diverifikasi di remote. Gunakan `BOLA_REMOTE` yang sama untuk operasi penulis, termasuk aktivasi dan serah terima.

### Opsi A · Timer systemd

Pasang [service](../ops/systemd/bola-backup.service) dan [timer](../ops/systemd/bola-backup.timer) dari bootstrap terverifikasi. Versi lama dapat menggunakan kedua berkas dari rilis baru. Unit memakai operator `bola-stage` dan memberi akses grup Docker pada proses backup. Siapkan `/etc/bola/backup.env` milik root dengan mode 0600. Sesuaikan jalur dengan instalasi.

```ini
BOLA_HOME=/srv/bola/runtime
BOLA_REMOTE=bola:Staging
RCLONE_CONFIG=/home/bola-stage/.config/rclone/rclone.conf
```

```bash
sudo install -m 0644 ops/systemd/bola-backup.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start bola-backup.service
sudo systemctl enable --now bola-backup.timer
systemctl list-timers bola-backup.timer
sudo journalctl -u bola-backup.service -n 50 --no-pager
```

Sebelum memindahkan penulis, jalankan `sudo systemctl disable --now bola-backup.timer`, tunggu service selesai dan periksa antrean. Jangan menghentikan backup di tengah pembekuan database.

### Opsi B · Crontab operator (jangan digandakan dengan systemd)

```cron
*/10 * * * * BOLA_HOME="$HOME/bola-runtime" BOLA_REMOTE="driveprivat:bola-runtime" "$HOME/bola-runtime/bundle/migrate.sh" backup --if-due >>"$HOME/bola-runtime/backup.log" 2>&1
```

Pastikan `PATH` cron mencakup Python, Docker dan `rclone`, lalu pantau log rotasi pada tiap VPS aktif.

### Perilaku backup, retry dan status

Jalankan juga `./migrate.sh backup --if-due` setelah aktivasi. Untuk cadangan langsung gunakan `./migrate.sh backup`.

- Host dalam fase `restored`, `paused` atau `retired` melewati backup terjadwal dengan hasil `host_inactive`. Pada host aktif, `not_due` berarti belum waktunya membuat snapshot.
- Backup jatuh tempo saat usianya mencapai 12 jam, saat melewati pukul 03.30 WIB, atau saat ada permintaan job. Permintaan yang berdekatan digabung hingga 20 menit. FIX-4 diutamakan.
- Pada host aktif dengan transfer tertunda, timer mengulangi transfer dan verifikasi sebelum membuat snapshot lain. Untuk backup manual, selesaikan `./migrate.sh retry` dahulu.
- Backup rutin menghentikan layanan selama penyalinan SQLite. Layanan dilanjutkan sebelum verifikasi, kompresi dan transfer. Unit systemd membatasi proses backup ke satu CPU dan RAM 2 GiB.

Pantau `pending`, `phase`, jam dan usia backup. Usia lebih dari 24 jam ditandai `expired`. Rclone mengunduh ulang setiap objek untuk memeriksa ukuran dan SHA-256. Penanda `READY.json` ditulis terakhir. Anggarkan biaya transfer pergi-pulang dan kapasitas untuk snapshot lengkap. Pertahankan sedikitnya dua generasi terverifikasi dan seluruh rilis pasangannya. Tidak ada penghapusan otomatis generasi remote atau salinan pra-startup. Awasi juga ruang disk lokal dan rotasi log.

## 7. Rollback

`./deploy.sh rollback` membatalkan hasil restore yang belum aktif tanpa menghapus file. Begitu startup pernah menulis atau layanan aktif, perintah menghentikan layanan dan membuat snapshot final baru. Pulihkan generasi itu di lokasi kosong, bandingkan hitungan dan waktu dengan catatan terbaru, lalu lakukan prosedur aktivasi satu penulis. Jangan memutar DNS ke ledger lama. Bila versi lama memerlukan skema berbeda, uji kompatibilitas dan rekonsiliasi terpisah lebih dahulu.
