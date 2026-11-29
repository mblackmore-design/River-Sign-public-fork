import { apiError } from "@/lib/api/http";
import { handleApi } from "@/lib/api/route";

// Upload links for large PDFs are not offered on this install: send the PDF
// in the create request itself (multipart/form-data, up to the upload limit).
export async function POST(request: Request) {
  return handleApi(request, "write", "api_upload_failure", async () =>
    apiError(
      404,
      "not_found",
      "This install takes the PDF in the create request, so send it there instead.",
    ),
  );
}
