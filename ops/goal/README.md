# GOAL harian pada VPS Live

Proses Python 3.11+ di host Linux memperkaya hasil dan statistik. Satu timer per penulis aktif. Web dan container scheduler tidak menerima kunci GOAL. Tidak ada perubahan pada model atau aturan penerbitan tiket.

## Cara kerja

- Timer berjalan pukul 07.15 WIB. Tiga tanggal UTC terakhir diperiksa kembali, ditambah tanggal dengan laga belum selesai dalam sepuluh hari terakhir. Batch diterima hanya setelah seluruh halaman lengkap. Laga yang dipindahkan lintas tanggal dan berbenturan ID perlu ditinjau.
- Untuk statistik, dahulukan waktu kickoff yang masih tertunda di ML1, lalu pertandingan terbaru dari liga yang dipetakan. Batas 950 percobaan sehari, termasuk percobaan ulang. Berhenti saat header menyisakan 50 atau kurang atau ada HTTP 429. Penanda kuota disimpan di cache privat. Setelah pindah host, cek juga sisa akun bersama sebelum memulai.
- Tabel `goal_fixtures` dan `goal_match_stats` berada di `thestats_dataset.db`. Nilai bertentangan ditandai dan dikosongkan. Riwayat hasil yang berubah masuk `goal_discrepancies` untuk ditinjau. Jangan memakai observasi pasca-kickoff sebagai fitur prediksi yang telah lewat.
- Periksa liga, musim yang sudah dikenal aplikasi, dua tim berurutan, waktu UTC tepat, alias dan benturan hari yang sama. Hanya skor regulasi yang konsisten dan laga yang belum punya identitas lain boleh melengkapi `matches`. Alias manual terikat ke ID, nama dan liga. Perubahan nama yang belum pasti tetap ditahan.
- Impor awal menyasar prediksi ML1 tertunda. Sesudah pemasangan, jadwal Sportmonks yang sudah terlihat sebelum kickoff juga bisa dilengkapi tanpa membuat prediksi baru. Hasil yang diterima disimpan bersama UID, alias dan revisi dalam satu transaksi dataset. Transaksi ML1 berikutnya mengambil hanya prediksi yang masih tertunda. Jika proses berhenti di antaranya, jalankan ulang. Bukti dari `goal_links` bisa diproses kembali tanpa menggandakan hasil.
- Pengambilan REST memakai kunci proses sendiri. Penulisan aplikasi memakai `live/state/jobs.lock` bersama scheduler dan backup. Host selain fase `active` dilewati. Hanya delapan database aplikasi yang ikut backup standar. Cache, ledger request dan rahasia harus dikelola terpisah.

## Pemasangan dan migrasi

Dari akar checkout yang sudah lulus CI, sebagai root pada host dengan operator `bola-stage`, runtime aktif di `/srv/bola-live/runtime`, dan backup yang sudah diverifikasi. Tempatkan kunci pada file privat milik root `/etc/bola/goal.key` mode 0600 lewat saluran privat. Jangan gunakan argumen CLI untuk nilai kuncinya.

```sh
install -d -m 755 /opt/bola-goal
install -m 644 ops/goal/{collect,daily,identity,sync}.py ops/goal/{aliases,leagues}.json /opt/bola-goal/
install -d -o bola-stage -g bola-stage -m 700 /srv/bola-live/goal-data
install -m 644 ops/systemd/bola-goal.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/bola-goal.{service,timer}
```

Bila ada cache lama yang terverifikasi, pindahkan salinan SQLite konsisten ke `goal-data/goal.db` dengan hak 0600 operator. Jangan menyalin SQLite yang masih aktif tanpa backup SQLite. Uji impor pada salinan terbaru dengan instance uji terpisah. Opsi `--seed` mengimpor cache lengkap tanpa jaringan. Tanpa cache, service biasa membuatnya pada pengambilan pertama.

```sh
systemctl start bola-goal.service
journalctl -u bola-goal.service -n 10 --no-pager
systemctl enable --now bola-goal.timer
systemctl list-timers bola-goal.timer --no-pager
```

Periksa jumlah pertandingan, penilaian baru, konflik, sisa kuota, kesehatan web dan backup. `cache_calls_utc` hanya menghitung permintaan di cache lokal. Angka sisa dari header mencakup pemakaian lain. Respons terakhir dapat berasal dari hari sebelumnya bila tidak ada panggilan baru.

Sebelum memindahkan penulis atau menghentikan job, jalankan `systemctl disable --now bola-goal.timer` dan tunggu service selesai. Pertahankan cache privat. Pasang ulang alat dan kunci di host baru setelah pemulihan dan konfirmasi penulis lama mati. Jika data bermasalah, tahan job, bandingkan `goal_links`, revisi skor dan `goal_evidence` dengan snapshot pra-impor. Pulihkan hanya di tujuan kosong dan rekonsiliasi perubahan sesudah snapshot sebelum mengganti penulis. Jangan menimpa database yang masih aktif.

Pengujian lokal tanpa jaringan memakai `python3 -B -m unittest discover -s ops/goal`.
