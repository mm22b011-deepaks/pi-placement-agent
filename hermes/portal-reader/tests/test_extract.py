import unittest

from placement_reader import extract


class ExtractTests(unittest.TestCase):
    def test_portal_time_and_ranges(self):
        self.assertEqual(extract.portal_time("20261113 19:30 Nov 13, 2026 07:30 PM - 09:30 PM"), ("2026-11-13 19:30", "2026-11-13 21:30"))
        self.assertEqual(extract.portal_time("20261105 Nov 05, 2026 11:59 PM"), ("2026-11-05 23:59", None))
        self.assertEqual(extract.portal_time("Nov 05, 2026 12:00 PM"), ("2026-11-05 12:00", None))
        self.assertEqual(extract.portal_time("-"), (None, None))
        self.assertEqual(extract.portal_time("20261106 11:00 PM Nov 06, 2026 11:00 PM - 02:00 AM"), ("2026-11-06 23:00", "2026-11-07 02:00"))

    def test_profile_cleanup(self):
        self.assertEqual(extract.clean_profile("Desk Quant Analyst Desk Quant Analyst"), "Desk Quant Analyst")
        self.assertEqual(extract.clean_profile("JUNIOR SOFTWARE ENGINEER JUNIOR SOFTWARE ENGINEER Registered Count: 162"), "JUNIOR SOFTWARE ENGINEER")
        self.assertEqual(extract.clean_profile("PGET"), "PGET")

    def test_tables(self):
        applied = {"tables": [[["Sl No.", "Company Name", "Profile Name", "Credits", "Resume", "Test SL", "Test Attendance", "GD SL", "Interview SL", "Offer Status", "Acceptance Status", "Actions"],
                               ["1", "Squarepoint Capital", "Desk Quant Analyst Desk Quant Analyst", "4", "", "Yes", "-", "No", "-", "-", "", "-"]]]}
        row = extract.applied(applied)[0]
        self.assertEqual((row["company"], row["role"], row["fields"]["Test SL"], row["fields"]["GD SL"]), ("Squarepoint Capital", "Desk Quant Analyst", "Yes", "No"))
        companies = {"tables": [[["Sl No.", "Incentive Points", "Credits"], ["1", "26", ""]],
                                [["Sl No.", "Company Name", "Profile Name", "Credits", "Profile Category", "Resume Deadline", "PPT", "Test", "GD", "External Link", "Whats App Link", "Action"],
                                 ["2", "Pluswealth", "Quant Quant Registered Count: 39", "6", "Finance", "20261105 Nov 05, 2026 11:59 PM", "", "", "", "https://forms.gle/x", "https://chat.whatsapp.com/y", "Register"],
                                 ["3", "Caterpillar Inc.", "Engineer Engineer", "3", "Core", "20261105 Nov 05, 2026 06:00 PM", "", "", "", "-", "", "Ineligible"]]]}
        rows = extract.companies(companies)
        self.assertEqual(rows[0]["external_link"], "https://forms.gle/x")
        self.assertEqual(rows[0]["deadline"], "2026-11-05 23:59")
        self.assertIsNone(rows[1]["external_link"])
        self.assertEqual(rows[1]["action"], "Ineligible")
        tests = {"tables": [[["Schedule Id", "Company Name", "View Profiles", "Mode", "Date & Time", "Venue / Link", "Room", "Stage"],
                             ["17", "Nutanix", "View", "Offline", "20261113 19:30 Nov 13, 2026 07:30 PM - 09:30 PM", "TBA", "", "TEST"],
                             ["18", "Astera", "View", "Offline", "Nov 05, 2026 06:00 PM - 07:00 PM", "RMN 101", "", "PPT"]]]}
        t = extract.tests(tests)
        self.assertEqual((t[0]["kind"], t[0]["venue"], t[0]["end"]), ("test", None, "2026-11-13 21:30"))
        self.assertEqual((t[1]["kind"], t[1]["venue"]), ("ppt", "RMN 101"))
        for junk in ["To be decided", "Venue will be informed later", "To be update", "test", "update later", "TBD"]:
            self.assertTrue(extract._is_placeholder(junk), junk)
        self.assertFalse(extract._is_placeholder("CRC 102, 103, 202"))


if __name__ == "__main__":
    unittest.main()
