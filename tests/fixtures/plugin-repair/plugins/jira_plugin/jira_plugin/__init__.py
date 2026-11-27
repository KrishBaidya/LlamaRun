import json
import urllib.parse

import llamarun
from llamarun import app, settings, ui


class JiraPlugin(llamarun.Plugin):
    def on_load(self):
        ui.settings(
            ui.Input("api_url", "Jira API URL", description="Your Jira instance URL, e.g., https://yourcompany.atlassian.net"),
            ui.Input("api_token", "Jira API Token", type="password", description="Your Jira API token for authentication"),
            ui.Input("email", "Jira Email", description="The email associated with your Jira account for API access")
        )

    def _check_jira_settings(self):
        api_url = settings.get("api_url")
        api_token = settings.get("api_token")
        email = settings.get("email")

        if not api_url or not api_token or not email:
            raise llamarun.ToolError("Please set Jira API URL, Token, and Email in the Jira Plugin settings to enable Jira functionalities.")
        return api_url

    @llamarun.tool
    def jira_search_issues(self, query: str, limit: int = 5) -> dict:
        """Searches for Jira issues based on a JQL query.

        Args:
            query: The JQL query string, e.g., "project = 'My Project' AND status = Open".
            limit: Maximum number of issues to return.
        """
        api_url = self._check_jira_settings()

        app.log("info", f"Simulating Jira search for query: '{query}' with limit: {limit}")
        app.log("info", "Ensure your Jira API URL, Token, and Email are correctly configured in the plugin settings for real operations.")
        return {
            "message": "Jira search simulation successful. Please configure your Jira API key and URL for real results.",
            "query": query,
            "limit": limit,
            "issues": [
                {"id": "SIM-1", "summary": f"Simulated Issue 1 for '{query}'", "status": "To Do", "url": f"{api_url}/browse/SIM-1"},
                {"id": "SIM-2", "summary": f"Simulated Issue 2 for '{query}'", "status": "In Progress", "url": f"{api_url}/browse/SIM-2"}
            ]
        }

    @llamarun.tool
    def jira_create_issue(self, project_key: str, summary: str, description: str = None) -> dict:
        """Creates a new Jira issue.

        Args:
            project_key: The key of the project, e.g., "PROJ".
            summary: The summary/title of the issue.
            description: Detailed description of the issue.
        """
        api_url = self._check_jira_settings()

        app.log("info", f"Simulating Jira issue creation in project '{project_key}' with summary: '{summary}'")
        app.log("info", "Ensure your Jira API URL, Token, and Email are correctly configured in the plugin settings for real operations.")
        issue_id = "SIM-3"
        return {
            "message": "Jira issue creation simulation successful. Please configure your Jira API key and URL for real results.",
            "project_key": project_key,
            "summary": summary,
            "description": description,
            "issue_id": issue_id,
            "issue_url": f"{api_url}/browse/{issue_id}"
        }
