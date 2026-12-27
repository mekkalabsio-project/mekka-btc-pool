import { Controller, Get, Header, Query } from '@nestjs/common';

import { LeaderboardResponse, LeaderboardService } from './leaderboard.service';

@Controller('info')
export class LeaderboardController {
  constructor(private readonly leaderboardService: LeaderboardService) {}

  @Get('leaderboard')
  @Header('Cache-Control', 'no-store')
  public getLeaderboard(
    @Query('limit') limit?: unknown,
  ): Promise<LeaderboardResponse> {
    return this.leaderboardService.getLeaderboard(limit);
  }
}
