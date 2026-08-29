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
 *
 * The pages are StaffPage.html / StudentPage.html rather than StaffApp.html /
 * StudentApp.html because Apps Script file names must be unique ACROSS types:
 * StaffApp.gs and StaffApp.html cannot coexist, and clasp push refuses the
 * project outright. Renaming these back would break deployment, not just
 * these two calls.
 */
/**
 * Inline another HTML file into a page template.
 *
 * Apps Script has no asset pipeline and no way to serve a static file, so a
 * shared fragment -- the brand mark, here -- is pulled in at render time. This
 * is why the pages are createTemplateFromFile rather than createHtmlOutput:
 * scriptlets only run on a template.
 */
function include(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

function doGet(e) {
  var page = (e && e.parameter && e.parameter.page) || 'student';

  if (page === 'staff') {
    return HtmlService.createTemplateFromFile('StaffPage')
      .evaluate()
      .setTitle('LUSU U-Pass — Staff')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1');
  }

  return HtmlService.createTemplateFromFile('StudentPage')
    .evaluate()
    .setTitle('LUSU U-Pass')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}
