import type { Metadata } from "next";
import { SiteHeader } from "@/components/SiteHeader";
import { CompareClient } from "./CompareClient";

export const metadata: Metadata = { title: "Compare" };

export default function ComparePage() {
  return (
    <>
      <SiteHeader />
      <CompareClient />
    </>
  );
}
