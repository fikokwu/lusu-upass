/**
 * The single web-app entry point.
 *
 * Apps Script allows exactly one doGet per project, and a second definition in
 * another file silently wins rather than erroring — so routing lives here and
 * nowhere else. Adding a page means adding a case below, not another doGet.
 *
 * The default route is the STUDENT page: it is the one ten thousand people
 * might open, while staff are a handful who can bookmark ?page=staff. Nothing
 * about the URL grants access — the staff page checks STAFF_EMAILS server-side
 * on every call it makes.
 */
function doGet(e) {
  var page = (e && e.parameter && e.parameter.page) || 'student';

  if (page === 'staff') {
    return HtmlService.createTemplateFromFile('StaffApp')
      .evaluate()
      .setTitle('LUSU U-Pass — Staff')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1');
  }

  return HtmlService.createTemplateFromFile('StudentApp')
    .evaluate()
    .setTitle('LUSU U-Pass')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}
