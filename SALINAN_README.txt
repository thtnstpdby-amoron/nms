Salinan program NMS (ZTE C300 Manager) - 2026-12-26
Sumber: /opt/nms di server production, setelah rilis sidebar-contrast (2026-12-25 23:58).

Yang SENGAJA TIDAK disertakan:
- .env.production dan semua file .env* (secret, password DB, kunci enkripsi, VAPID, API key)
- src/data/          (daftar OLT/perangkat, bisa berisi kredensial perangkat)
- backups/, .ftth-2b-rev1/   (backup database / migrasi)
- node_modules/, api/node_modules/, .npm/, .cache/   (bisa dipasang ulang)
- .lesshst

Untuk menjalankan ulang:
1. Buat file .env.production sendiri (lihat CONFIGURATION.md untuk daftar variabel).
2. Buat folder src/data dan isi daftar perangkat sendiri.
3. npm ci   (dan di folder api: npm ci)
4. Folder dist/ sudah berisi hasil build; bisa di-build ulang dengan npm run build.
