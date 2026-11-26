import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "iCloud Recovery",
  description: "Search your local recovery catalog and restore deleted files to iCloud Drive.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return <html lang="en"><body>{children}</body></html>;
}
