# Menguji parlay sebelum kickoff

Di **Pilihan**, pilih satu pasar untuk tiap laga. Setelah ada 2–10 pertandingan berbeda, buka **Lihat pilihan** di HP atau panel **Pilihanmu** di desktop. Isi odds desimal total dari tiket yang sedang dibandingkan bila ada. Misalnya, harga total 3,25 mensyaratkan tingkat keberhasilan 1/3,25 atau 30,77% untuk impas tanpa biaya dan tanpa pembatalan.

Tekan **Simpan tiket uji**. Server memeriksa ulang waktu terbit, kickoff, konflik, status, ID dan edisi. Jika ada perubahan, perbarui daftar lalu susun kembali. Estimasi mengalikan peluang terbit antarpertandingan dengan asumsi independensi. Pertandingan yang berkaitan bisa membuat asumsi ini meleset. Peluang gabungan bukan ukuran keuntungan.

- **Riwayat simulasi** menyimpan maksimal sepuluh tiket di browser ini. Menghapus data situs menghapus riwayat. Riwayat ini terpisah dari draf, tiket resmi FIX-4 dan pelatihan model. Aplikasi tidak mengirim taruhan atau uang.
- **Cek hasil** membaca penilaian edisi asli, termasuk bila pertandingan sudah keluar dari daftar pra-laga. Satu pilihan meleset menggagalkan tiket. Laga batal dikeluarkan dari evaluasi kecocokan. Jika semuanya batal, tiket juga batal. Tanpa rincian odds per laga, harga total setelah pembatalan tidak dapat dihitung ulang.
- **Periksa** menandakan edisi asli belum berhasil dicocokkan. **Menunggu** berarti hasil belum mencukupi. Pilihan tanpa skor tidak diberi hasil rekaan.
- Draf biasa masih dapat memuat 12 pilihan. Untuk beberapa pasar dalam pertandingan yang sama, estimasi memerlukan matriks skor satu edisi yang sama. Tiket uji hanya menerima satu pasar per laga.

## Evaluasi historis

Jalankan dari root repo dengan Node 24, menggunakan salinan SQLite mandiri dari satu waktu pengambilan. Ganti rentang WIB dan waktu UTC dengan cakupan snapshot. Bila tidak ada basis harga, hilangkan opsi `--market`.

```sh
node scripts/evaluate-parlay.ts \
  --picks /salinan/picks.db \
  --market /salinan/market_snapshots.db \
  --from 2026-11-25 --to 2026-12-23 \
  --as-of 2026-12-25T13:30:09.288Z
```

Utamakan `mode=stored`. Periksa tanggal tanpa bukti, tiket yang ditahan, pilihan tertunda, jumlah hasil dan cakupan harga sebelum membaca rasio. Untuk rekonstruksi observasional, lihat `--help`. Rekonstruksi harus dilaporkan terpisah dari keputusan dan tiket yang benar-benar terbit.

- `ticket_hit_rate` dihitung atas tiket yang bisa dinyatakan tepat atau meleset. `brier_independence` adalah rata-rata kuadrat selisih peluang gabungan tersimpan terhadap hasil biner pada tiket yang memiliki estimasi sah. Nilai lebih rendah lebih baik pada kelompok yang sama.
- `priced_settled_tickets` menghitung tiket selesai dengan harga seluruh pilihan dari satu penyedia sebelum batas waktu. `roi_units` memakai satu unit per tiket yang dapat dihargai. Nilai `null` berarti hasil finansial belum dapat dihitung.
- Periksa juga kelengkapan waktu pengambilan harga, kecocokan pasar, aturan pembatalan, biaya dan ketersediaan harga saat tiket benar-benar bisa dimainkan. Hasil historis FIX-4 tidak membuktikan kinerja tiket sepuluh laga. Sebelum mengambil keputusan, kumpulkan tiket prospektif lengkap dan bandingkan model di periode yang tidak dipakai saat pengembangan.
