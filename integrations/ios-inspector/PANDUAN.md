# Memasang OpenCodeInspector di app iOS

Dengan SDK ini, **Inspect 2D** bisa menampilkan kelas UIKit asli seperti `UIButton` dan subclass milik app. Panduan ini memakai Growin’ Dev sebagai contoh. Siapkan Xcode, satu iOS Simulator, dan source project yang bisa kamu build.

## 1. Tambahkan package ke target app

Salin seluruh folder [ios-inspector](.) ke repo app, misalnya ke `Vendor/ios-inspector`. Di Xcode, pilih **File → Add Package Dependencies → Add Local**, lalu pilih folder yang berisi `Package.swift`. Hubungkan produk **OpenCodeInspector** ke target aplikasi yang akan di-install. Untuk Growin’ Dev, periksa bahwa bundle identifier targetnya `com.mandirisekuritas.growin.dev`.

## 2. Sertakan manifest di dalam bundle

Di target yang sama, buka **Build Phases** dan tambahkan **Run Script** setelah **Copy Bundle Resources**. Matikan **Based on dependency analysis** supaya setiap build mendapat identitas baru. Isi script dengan satu baris berikut.

```sh
/bin/bash "$SCRIPT_INPUT_FILE_0"
```

Tambahkan **Input Files** dalam urutan berikut, satu entri per baris. Contoh ini menempatkan `Vendor` di bawah `$(SRCROOT)`. Sesuaikan jika struktur repo berbeda.

1. `$(SRCROOT)/Vendor/ios-inspector/Tools/package_xcode.sh`
2. `$(SRCROOT)/Vendor/ios-inspector/Tools/package_evidence.py`
3. Path ke minimal satu file Swift milik target app. Pilih file yang benar-benar ada di project. Anotasi `// inspector-evidence` bersifat opsional untuk hierarchy dan berguna bila ingin menyertakan potongan source.

Tambahkan satu **Output File**:

```text
$(TARGET_BUILD_DIR)/$(UNLOCALIZED_RESOURCES_FOLDER_PATH)/InspectorEvidence.json
```

Biarkan build phase aktif di semua konfigurasi. Script membuat manifest ketika destination adalah simulator dan **Active Compilation Conditions** mencakup `DEBUG`. Untuk konfigurasi lain script membersihkan manifest lama.

## 3. Jalankan listener setelah window tampil

Untuk app UIKit dengan `SceneDelegate`, tambahkan import berikut di file pemilik window.

```swift
#if DEBUG && targetEnvironment(simulator)
import OpenCodeInspector
#endif
```

Tambahkan properti dan metode berikut **di dalam** `SceneDelegate`. Properti menyimpan listener selama scene digunakan.

```swift
#if DEBUG && targetEnvironment(simulator)
private var inspector: InspectorRefresh?

@MainActor
private func startInspectorIfNeeded() {
    guard inspector == nil,
          ProcessInfo.processInfo.arguments.contains("--export-inspector"),
          let scene = window?.windowScene else { return }

    do {
        inspector = try InspectorRefresh(
            windows: { [weak scene] in scene?.windows ?? [] },
            enableViewHierarchy: true,
            onError: { print("OpenCodeInspector:", $0) }
        )
    } catch {
        print("OpenCodeInspector gagal dimulai:", error)
    }
}
#endif
```

Panggil metode itu **setelah** window ditampilkan, misalnya tepat setelah pemanggilan `makeKeyAndVisible()` yang sudah ada. Kalau app memakai `AppDelegate` atau coordinator, taruh listener di objek yang memiliki window dan sesuaikan cara mengambil `windowScene`.

```swift
#if DEBUG && targetEnvironment(simulator)
startInspectorIfNeeded()
#endif
```

## 4. Build, relaunch, dan cek di Inspect

1. Build ulang target **Debug** untuk iOS Simulator dan install hasilnya.
2. Di OpenCode buka **iOS Simulator → Tools → Project and build**. Pilih project, scheme, dan simulator yang sama, centang **Enable inspector on relaunch**, lalu **Relaunch**. Jika menjalankan app dari Xcode, aktifkan `--export-inspector` di **Edit Scheme → Run → Arguments → Arguments Passed On Launch**, lalu jalankan ulang.
3. Tampilkan layar app, buka **Inspect 2D** dan lihat label di atas pohon view. **Accessibility hierarchy** bisa muncul selama pengambilan data. Saat label berubah menjadi **UIKit view hierarchy**, pilih sebuah view dan periksa nama kelasnya di Properties. Mode **Live** menggunakan hierarchy aksesibilitas.

### Kalau masih muncul XCTest

Periksa build yang benar-benar terpasang. Jalankan perintah berikut **di Mac yang menjalankan simulator**. Jika beberapa simulator menyala, ganti `booted` dengan UDID yang dipilih di OpenCode. Untuk app lain, ganti bundle ID.

```sh
bundle_id=com.mandirisekuritas.growin.dev
app=$(xcrun simctl get_app_container booted "$bundle_id" app) &&
    ls -l "$app/InspectorEvidence.json"
data=$(xcrun simctl get_app_container booted "$bundle_id" data) &&
    ls -l "$data/Library/Caches/OpenCodeInspector/v1.json"
```

- **Manifest tidak ditemukan:** cek target, urutan build phase, input/output, dan kondisi `DEBUG`; lalu install ulang build yang baru.
- **Manifest ada, tetapi `v1.json` tidak ditemukan:** cek launch argument, waktu pemanggilan setelah window tampil, serta pesan `OpenCodeInspector` di konsol Xcode.
- **Kedua file ada, tetapi label tetap Accessibility hierarchy:** pastikan app itu berada di depan pada simulator terpilih, listener masih disimpan, dan `enableViewHierarchy: true` aktif. Buka kembali Inspect 2D untuk capture baru. File cache dari peluncuran lama bisa tetap ada; label **UIKit view hierarchy** membuktikan capture saat ini berhasil.

Lihat [dokumentasi SDK](README.md) untuk pemetaan source, capture SwiftUI, dan format data.
