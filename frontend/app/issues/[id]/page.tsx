import { notFound } from "next/navigation";
import IssueDetail from "@/components/issues/IssueDetail";

export const metadata = {
  title: "Issue · 4XBO",
};

export default function IssueDetailPage({ params }: { params: { id: string } }) {
  const id = Number(params.id);
  if (!Number.isInteger(id) || id <= 0) notFound();
  return <IssueDetail issueId={id} />;
}
