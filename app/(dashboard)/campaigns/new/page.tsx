import CampaignBuilder from "@/components/campaign-builder";

export default async function NewCampaignPage({
  searchParams,
}: PageProps<"/campaigns/new">) {
  const { existing } = await searchParams;
  return <CampaignBuilder mode="new" forExistingComments={existing === "1"} />;
}
