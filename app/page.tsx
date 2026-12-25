/**
 * BERANDA — satu hero AMOLED (brief frontend Beranda/Analisa/Jadwal §3).
 *
 * Halaman berakhir sesudah hero: wordmark + navigasi global di kepala,
 * lalu panel responsif — judul Barlow dua baris, subteks, CTA
 * "Lihat Analisa" ke /analisa, dan bola grafit statis di bawah.
 * Tidak ada pembaca data di rute ini: sorotan, jadwal berikutnya, dan
 * ringkasan hasil TIDAK lagi dirender di sini (fungsi bacanya tetap
 * hidup untuk /bukti dan tes parity); teks status penyegaran pindah
 * ke footer Jadwal. Tanpa canvas/Three.js/GSAP — gerak maksimal
 * reveal CSS singkat pada artwork, hormat prefers-reduced-motion
 * lewat override global.
 */
import Link from "next/link";
import Image from "next/image";
import { TopBar } from "../components/Nav";
import bolaGrafit from "./bola-hero-grafit.webp";

export default function LandingPage() {
  return (
    <div className="flex min-h-full flex-col bg-kertas text-tinta">
      <TopBar denganCari={false} />

      <main id="main-content" className="flex-1">
        <section className="arandi-hero shell-x mx-auto flex w-full max-w-[1200px] flex-col items-center text-center">
          <h1 className="font-sans text-[38px] leading-[1.02] font-bold tracking-[-0.02em] text-tinta min-[390px]:text-[43px] md:text-[68px]">
            <span className="block">Baca laga.</span>
            <span className="block">Susun parlay.</span>
          </h1>
          <p className="mt-[16px] max-w-md text-[15px] leading-relaxed text-sekunder md:text-[17px]">
            Cek peluang tiap laga sebelum menyusun tiket.
          </p>
          <p className="mt-7">
            <Link
              href="/analisa"
              prefetch={false}
              className="inline-flex min-h-[48px] items-center gap-1.5 rounded-full bg-jingga px-7 text-[15px] font-semibold whitespace-nowrap text-accent-ink transition-opacity duration-[var(--duration-micro)] hover:opacity-90"
            >
              Lihat Analisa <span aria-hidden="true">›</span>
            </Link>
          </p>
          <div className="hero-masuk">
            <svg className="arandi-orbit" viewBox="0 0 400 400" fill="none" aria-hidden="true">
              <circle cx="200" cy="200" r="187" stroke="#78bdcf" strokeOpacity=".6" strokeWidth="4" strokeDasharray="0.8 10.72" />
              <path d="M28 273C53 329 109 373 179 386M221 14C291 23 348 70 372 127" stroke="currentColor" strokeWidth="1.5" />
              <path d="M24 319 376 81" stroke="#6790a5" strokeDasharray="4 4" />
              <g fill="currentColor">
                <circle cx="45" cy="305" r="4" />
                <circle cx="355" cy="95" r="4" />
              </g>
            </svg>
            <Image
              src={bolaGrafit}
              alt=""
              width={760}
              height={630}
              priority
              sizes="(min-width: 1200px) 605px, (min-width: 768px) 50vw, (min-width: 520px) 450px, 86vw"
              className="h-auto w-[min(350px,92vw)] sm:w-[380px] lg:w-[520px] [@media(max-height:760px)]:w-[270px]"
            />
          </div>
        </section>
      </main>
    </div>
  );
}
